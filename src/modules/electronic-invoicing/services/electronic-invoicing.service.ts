import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as crypto from 'crypto';
import { Repository } from 'typeorm';
import {
  ElectronicInvoice,
  ElectronicInvoiceStatus,
} from '../../../entities/electronic-invoice.entity';
import { ElectronicInvoiceWebhookLog } from '../../../entities/electronic-invoice-webhook-log.entity';
import { Venta } from '../../../entities/venta.entity';
import {
  ConfigureHistratosWebhookDto,
  EmitSaleEcfDto,
  IssueCreditNoteDto,
  TestHistratosWebhookDto,
} from '../dto/electronic-invoicing.dto';
import {
  HistratosEstatusDgiiWebhookPayload,
  HistratosSecuenciaItem,
  HistratosSignInvoiceItem,
  HistratosSignInvoiceRequest,
} from '../interfaces/histratos-api.interface';
import { HistratosClientService } from './histratos-client.service';

const round2 = (value: number): number =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

const sanitizeAscii80 = (input: string): string => {
  const normalized = input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ñÑ]/g, (ch) => (ch === 'ñ' ? 'n' : 'N'))
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (normalized || 'Producto').slice(0, 80);
};

const formatHistratosDateTime = (dateInput: Date | string): string => {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Santo_Domingo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  return formatter.format(safeDate).replace(' ', 'T');
};

const mapDgiiStatusToInternal = (
  statusName?: string | null,
): ElectronicInvoiceStatus => {
  const key = (statusName ?? '').trim().toLowerCase();
  if (key === 'aprobado' || key === 'aceptado') {
    return 'ACCEPTED';
  }
  if (key === 'aprobado condicional' || key === 'aceptado condicional') {
    return 'CONDITIONAL_ACCEPTED';
  }
  if (key === 'rechazado') {
    return 'REJECTED';
  }
  if (key === 'fallido' || key === 'fall') {
    return 'FAILED';
  }
  if (key === 'error') {
    return 'ERROR';
  }
  return 'PENDING';
};

const isFinalApprovedStatus = (status?: string | null): boolean => {
  return status === 'ACCEPTED' || status === 'CONDITIONAL_ACCEPTED';
};

@Injectable()
export class ElectronicInvoicingService {
  private readonly logger = new Logger(ElectronicInvoicingService.name);

  constructor(
    private readonly histratosClient: HistratosClientService,
    private readonly configService: ConfigService,
    @InjectRepository(ElectronicInvoice)
    private readonly invoiceRepo: Repository<ElectronicInvoice>,
    @InjectRepository(ElectronicInvoiceWebhookLog)
    private readonly webhookLogRepo: Repository<ElectronicInvoiceWebhookLog>,
    @InjectRepository(Venta)
    private readonly ventaRepo: Repository<Venta>,
  ) {}

  getConfigStatus() {
    return this.histratosClient.getEnvironmentSummary();
  }

  async testConnection() {
    return this.histratosClient.testConnection();
  }

  async generateApiKey() {
    return this.histratosClient.generateApiKey();
  }

  async getCompanyInfo() {
    return this.histratosClient.getCompany();
  }

  async getSequences(pageIndex = 1, pageSize = 50): Promise<HistratosSecuenciaItem[]> {
    const res = await this.histratosClient.getSequences(pageIndex, pageSize);
    return Array.isArray(res.data) ? res.data : [];
  }

  private async resolveTipoEcfId(codigoTipoEcf: string): Promise<number> {
    const sequences = await this.getSequences(1, 50);
    const matching = sequences.filter(
      (s) => String(s.codigoTipoEcf) === String(codigoTipoEcf) && !s.bloqueado,
    );
    const available = matching.find(
      (s) => Number(s.secuenciaActual) <= Number(s.finSecuencia),
    );
    const chosen = available ?? matching[0];
    if (!chosen) {
      throw new BadRequestException(
        `No existe un rango de secuencia configurado y activo en Histratos para e-CF tipo ${codigoTipoEcf}.`,
      );
    }
    return chosen.idTipoEcf;
  }

  private mapPaymentType(
    metodoPago?: string | null,
    estadoPago?: string | null,
  ): 1 | 2 | 3 | 4 | 8 {
    if (estadoPago === 'pendiente') {
      return 4;
    }
    const raw = (metodoPago ?? '').toLowerCase();
    if (raw.includes('efectivo')) return 1;
    if (raw.includes('transfer') || raw.includes('cheque') || raw.includes('dep')) {
      return 2;
    }
    if (raw.includes('tarjeta')) return 3;
    if (raw.includes('credito') || raw.includes('crédito')) return 4;
    return 8;
  }

  private buildSignPayloadForSale(params: {
    sale: Venta;
    ecfType: '31' | '32';
    ecfNumber: string;
    sequenceExpiresAt?: Date | null;
    buyerTaxId?: string | null;
    buyerName?: string | null;
    buyerAddress?: string | null;
    buyerPhone?: string | null;
  }): HistratosSignInvoiceRequest {
    const { sale, ecfType, ecfNumber, sequenceExpiresAt } = params;
    const rncVendedor = this.histratosClient.getConfiguredRnc();
    const hasItbis = round2(Number(sale.impuesto || 0)) > 0;
    const isPlatformOrder = /ubereats|pedidosya/i.test(sale.metodoPago ?? '');

    const rawItems = sale.items ?? [];
    if (rawItems.length === 0) {
      throw new BadRequestException(
        'La venta no tiene artículos para generar el comprobante electrónico.',
      );
    }

    const articulos: HistratosSignInvoiceItem[] = rawItems.map((item, idx) => {
      const qty = Math.max(0.01, round2(Number(item.cantidad || 1)));
      const unitPrice = Math.max(0, round2(Number(item.precio || 0)));
      const lineAmount = round2(unitPrice * qty);
      return {
        NumeroLinea: idx + 1,
        ArticuloDescripcion: sanitizeAscii80(item.nombre || 'Producto'),
        ServicioInd: '1',
        CantidadArticulo: qty,
        UnidadMedida: '43',
        PrecioUnitario: unitPrice,
        MontoArticulo: lineAmount,
        TipoImpuesto: unitPrice === 0 ? 4 : hasItbis ? 1 : 4,
      };
    });

    const itemsGrossSum = round2(
      articulos.reduce((acc, row) => acc + Number(row.MontoArticulo || 0), 0),
    );
    const discountAmount = isPlatformOrder
      ? 0
      : Math.max(0, round2(Number(sale.descuento || 0)));
    const netBase = Math.max(0, round2(itemsGrossSum - discountAmount));
    const taxAmount = hasItbis ? round2(netBase * 0.18) : 0;
    const totalAmount = round2(netBase + taxAmount);

    const cleanBuyerTaxId = (params.buyerTaxId ?? '').replace(/\D/g, '');
    const requiresBuyerRnc = ecfType === '31' || totalAmount >= 250_000;

    if (requiresBuyerRnc && (!cleanBuyerTaxId || (cleanBuyerTaxId.length !== 9 && cleanBuyerTaxId.length !== 11))) {
      throw new BadRequestException(
        ecfType === '31'
          ? 'El comprobante E31 (Crédito Fiscal) requiere RNC (9 dígitos) o Cédula (11 dígitos) válido del comprador.'
          : 'Para facturas de consumo de DOP 250,000.00 o más es obligatorio indicar RNC o Cédula del comprador.',
      );
    }

    const resolvedBuyerName =
      (params.buyerName ?? '').trim() ||
      sale.cliente?.businessName ||
      sale.cliente?.nombre ||
      sale.clienteNombre ||
      'CONSUMIDOR FINAL';

    if (requiresBuyerRnc && !resolvedBuyerName.trim()) {
      throw new BadRequestException(
        'Debe indicar el nombre o razón social del comprador.',
      );
    }

    const isCredit = sale.estadoPago === 'pendiente';
    const paymentType = this.mapPaymentType(sale.metodoPago, sale.estadoPago);
    const fechaExpedicion = formatHistratosDateTime(sale.fecha ?? new Date());
    const numericInvoiceNumber =
      Number(String(sale.factura ?? '').replace(/\D/g, '')) ||
      Math.floor(Date.now() / 1000) % 1_000_000;

    const payload: HistratosSignInvoiceRequest = {
      NumeroFactura: numericInvoiceNumber,
      Ecf: ecfNumber,
      TipoEcf: ecfType,
      RncVendedor: rncVendedor,
      FechaExpedicion: fechaExpedicion,
      FechaLimitePago: fechaExpedicion,
      MontoImpuestoInd: 0,
      TipoIngreso: this.histratosClient.getDefaultIncomeType(),
      CondicionPago: isCredit ? '2' : '1',
      TipoMoneda: 'DOP',
      TasaIntercambio: 1,
      MontoTotalFacturado: totalAmount,
      MontoTotalImpuesto: taxAmount,
      NombreNegocioComprador: sanitizeAscii80(resolvedBuyerName),
      DireccionComprador: sanitizeAscii80(
        params.buyerAddress ?? sale.cliente?.direccion ?? 'NT',
      ),
      Articulos: articulos,
      Pagos: [
        {
          Tipo: paymentType,
          Monto: totalAmount,
        },
      ],
    };

    if (ecfType === '31' && sequenceExpiresAt) {
      payload.SecuenciaFechaExp = formatHistratosDateTime(sequenceExpiresAt);
    }

    if (requiresBuyerRnc) {
      payload.RncComprador = cleanBuyerTaxId;
    }

    const cleanPhone = (params.buyerPhone ?? sale.cliente?.telefono ?? '').replace(
      /\D/g,
      '',
    );
    if (cleanPhone.length >= 7) {
      payload.CelularComprador = cleanPhone;
    }

    if (discountAmount > 0) {
      payload.AjusteFactura = [
        {
          TipoAjuste: 'D',
          TipoValor: '$',
          CategoriaImpuesto: hasItbis ? 1 : 4,
          Valor: discountAmount,
          DescripcionAjuste: 'Descuento',
        },
      ];
    }

    return payload;
  }

  async emitForSale(
    saleId: string,
    dto: EmitSaleEcfDto,
    userId?: string,
  ): Promise<ElectronicInvoice> {
    const sale = await this.ventaRepo.findOne({
      where: { id: saleId },
      relations: ['items', 'cliente'],
    });
    if (!sale) {
      throw new NotFoundException(`Venta ${saleId} no encontrada.`);
    }

    if (sale.metodoPago === 'uberEats' || sale.metodoPago === 'pedidosYa') {
      throw new BadRequestException(
        'Las ventas de UberEats y PedidosYa no emiten comprobante fiscal e-CF desde el sistema.',
      );
    }

    if (
      sale.ecfNumber &&
      (sale.ecfStatus === 'PENDING' || isFinalApprovedStatus(sale.ecfStatus))
    ) {
      throw new ConflictException(
        `La venta ya tiene un e-CF emitido (${sale.ecfNumber} - ${sale.ecfStatusName ?? sale.ecfStatus}).`,
      );
    }

    const rncVendedor = this.histratosClient.getConfiguredRnc();
    const empresaId = await this.histratosClient.resolveEmpresaId();

    const buyerTaxId =
      (dto.buyerTaxId ?? sale.buyerTaxId ?? sale.cliente?.taxId ?? '')
        .replace(/\D/g, '') || null;
    const buyerName =
      (
        dto.buyerName ??
        sale.buyerName ??
        sale.cliente?.businessName ??
        sale.cliente?.nombre ??
        sale.clienteNombre ??
        'CONSUMIDOR FINAL'
      ).trim();

    let ecfNumber = sale.ecfNumber;
    let sequenceExpiresAt = sale.ecfSequenceExpiresAt;

    if (ecfNumber && sale.ecfType === dto.ecfType && sale.ecfStatus === 'SIGN_FAILED') {
      const existingStatus = await this.histratosClient
        .getInvoiceStatus(rncVendedor, ecfNumber)
        .catch(() => null);
      if (existingStatus && existingStatus.status !== null) {
        return this.syncSaleStatus(saleId);
      }
      if (sale.ecfSequenceUsed === true) {
        ecfNumber = null;
        sequenceExpiresAt = null;
      }
    } else if (
      ecfNumber &&
      (sale.ecfType !== dto.ecfType || sale.ecfSequenceUsed !== false)
    ) {
      ecfNumber = null;
      sequenceExpiresAt = null;
    }

    const signPayloadPreview = this.buildSignPayloadForSale({
      sale,
      ecfType: dto.ecfType,
      ecfNumber: ecfNumber ?? 'E000000000000',
      sequenceExpiresAt,
      buyerTaxId,
      buyerName,
      buyerAddress: dto.buyerAddress,
      buyerPhone: dto.buyerPhone,
    });

    if (!ecfNumber) {
      const idTipoEcf = await this.resolveTipoEcfId(dto.ecfType);
      const reserved = await this.histratosClient.reserveNextSequence(
        idTipoEcf,
        empresaId,
      );
      ecfNumber = reserved.ecf;
      sequenceExpiresAt = reserved.fechaExpiracion
        ? new Date(reserved.fechaExpiracion)
        : null;
    }

    const finalPayload: HistratosSignInvoiceRequest = {
      ...signPayloadPreview,
      Ecf: ecfNumber,
      ...(dto.ecfType === '31' && sequenceExpiresAt
        ? { SecuenciaFechaExp: formatHistratosDateTime(sequenceExpiresAt) }
        : {}),
    };

    const invoiceRecord = this.invoiceRepo.create({
      saleId: sale.id,
      environment: this.histratosClient.getEnvironmentName(),
      companyId: empresaId,
      issuerRnc: rncVendedor,
      ecfType: dto.ecfType,
      ecfNumber,
      sequenceExpiresAt,
      buyerTaxId: finalPayload.RncComprador ?? buyerTaxId,
      buyerName: finalPayload.NombreNegocioComprador ?? buyerName,
      currency: finalPayload.TipoMoneda,
      subtotalAmount: round2(Number(sale.subtotal || 0)),
      discountAmount: round2(Number(sale.descuento || 0)),
      taxAmount: finalPayload.MontoTotalImpuesto,
      totalAmount: finalPayload.MontoTotalFacturado,
      status: 'RESERVED',
      dgiiStatusName: 'Reservado',
      requestPayload: finalPayload as unknown as Record<string, unknown>,
      createdByUserId: userId ?? null,
    });
    const savedInvoice = await this.invoiceRepo.save(invoiceRecord);

    await this.ventaRepo.update(sale.id, {
      isElectronicInvoice: true,
      ecfType: dto.ecfType,
      ecfNumber,
      ecfSequenceExpiresAt: sequenceExpiresAt,
      ecfStatus: 'RESERVED',
      ecfStatusName: 'Reservado',
      ecfStatusMessage: null,
      buyerTaxId: finalPayload.RncComprador ?? buyerTaxId,
      buyerName: finalPayload.NombreNegocioComprador ?? buyerName,
    });

    try {
      const signResult = await this.histratosClient.signInvoice(finalPayload);
      const signed = signResult.responses;
      if (!signed) {
        throw new Error('Histratos no devolvió datos de firma.');
      }

      const signedDate = signed.fecha ? new Date(signed.fecha) : new Date();
      savedInvoice.status = 'PENDING';
      savedInvoice.dgiiStatusName = 'Pendiente DGII';
      savedInvoice.statusMessage = 'Firmado correctamente, en espera de respuesta DGII.';
      savedInvoice.securityCode = signed.codigoSeguridad;
      savedInvoice.signedAt = signedDate;
      savedInvoice.qrUrl = signed.qrurl;
      savedInvoice.xmlContent = signed.xml;
      savedInvoice.responsePayload = signResult as unknown as Record<string, unknown>;
      await this.invoiceRepo.save(savedInvoice);

      await this.ventaRepo.update(sale.id, {
        ecfStatus: 'PENDING',
        ecfStatusName: 'Pendiente DGII',
        ecfStatusMessage: savedInvoice.statusMessage,
        ecfSecurityCode: signed.codigoSeguridad,
        ecfSignedAt: signedDate,
        ecfQrUrl: signed.qrurl,
        ecfXml: signed.xml,
      });

      return savedInvoice;
    } catch (error) {
      const reason =
        error instanceof Error
          ? error.message
          : 'Error desconocido al firmar comprobante.';
      savedInvoice.status = 'SIGN_FAILED';
      savedInvoice.dgiiStatusName = 'Error de firma';
      savedInvoice.statusMessage = reason;
      await this.invoiceRepo.save(savedInvoice);

      await this.ventaRepo.update(sale.id, {
        ecfStatus: 'SIGN_FAILED',
        ecfStatusName: 'Error de firma',
        ecfStatusMessage: reason,
      });

      throw error;
    }
  }

  async issueCreditNoteForSale(
    saleId: string,
    dto: IssueCreditNoteDto,
    userId?: string,
  ): Promise<ElectronicInvoice> {
    const sale = await this.ventaRepo.findOne({
      where: { id: saleId },
      relations: ['items', 'cliente'],
    });
    if (!sale) {
      throw new NotFoundException(`Venta ${saleId} no encontrada.`);
    }

    if (!sale.ecfNumber) {
      throw new BadRequestException(
        'La venta seleccionada no tiene un e-CF emitido para modificar con Nota de Crédito.',
      );
    }

    const rncVendedor = this.histratosClient.getConfiguredRnc();
    const empresaId = await this.histratosClient.resolveEmpresaId();

    const remoteStatus = await this.histratosClient.getInvoiceStatus(
      rncVendedor,
      sale.ecfNumber,
    );
    const normalizedOriginalStatus = mapDgiiStatusToInternal(remoteStatus.statusName);
    if (!isFinalApprovedStatus(normalizedOriginalStatus)) {
      throw new BadRequestException(
        `No se puede emitir Nota de Crédito (E34): el e-CF ${sale.ecfNumber} está en estado "${remoteStatus.statusName ?? sale.ecfStatusName ?? 'Desconocido'}". Debe estar Aprobado o Aprobado Condicional en DGII.`,
      );
    }

    const referenceDate = sale.ecfSignedAt ?? sale.fecha ?? new Date();
    const diffDays =
      (Date.now() - new Date(referenceDate).getTime()) / (1000 * 60 * 60 * 24);
    const notaCreditoInd: 0 | 1 = diffDays <= 30 ? 0 : 1;

    const hasItbis = round2(Number(sale.impuesto || 0)) > 0;
    let articulos: HistratosSignInvoiceItem[] = [];
    let taxAmount = 0;
    let totalAmount = 0;

    if (dto.customAmount && dto.customAmount > 0) {
      const targetTotal = round2(dto.customAmount);
      if (hasItbis) {
        const net = round2(targetTotal / 1.18);
        taxAmount = round2(targetTotal - net);
        totalAmount = targetTotal;
        articulos = [
          {
            NumeroLinea: 1,
            ArticuloDescripcion: sanitizeAscii80(
              dto.customItemDescription ?? 'Ajuste por nota de credito',
            ),
            ServicioInd: '1',
            CantidadArticulo: 1,
            UnidadMedida: '43',
            PrecioUnitario: net,
            MontoArticulo: net,
            TipoImpuesto: 1,
          },
        ];
      } else {
        totalAmount = targetTotal;
        taxAmount = 0;
        articulos = [
          {
            NumeroLinea: 1,
            ArticuloDescripcion: sanitizeAscii80(
              dto.customItemDescription ?? 'Ajuste por nota de credito',
            ),
            ServicioInd: '1',
            CantidadArticulo: 1,
            UnidadMedida: '43',
            PrecioUnitario: targetTotal,
            MontoArticulo: targetTotal,
            TipoImpuesto: 4,
          },
        ];
      }
    } else {
      const basePayload = this.buildSignPayloadForSale({
        sale,
        ecfType: (sale.ecfType === '31' ? '31' : '32') as '31' | '32',
        ecfNumber: sale.ecfNumber,
        buyerTaxId: sale.buyerTaxId,
        buyerName: sale.buyerName,
      });
      articulos = basePayload.Articulos;
      taxAmount = basePayload.MontoTotalImpuesto;
      totalAmount = basePayload.MontoTotalFacturado;
    }

    const idTipoEcf = await this.resolveTipoEcfId('34');
    const reserved = await this.histratosClient.reserveNextSequence(
      idTipoEcf,
      empresaId,
    );

    const nowDate = formatHistratosDateTime(new Date());
    const modifiedDate = formatHistratosDateTime(referenceDate);

    const payload: HistratosSignInvoiceRequest = {
      NumeroFactura:
        Number(String(sale.factura ?? '').replace(/\D/g, '')) ||
        Math.floor(Date.now() / 1000) % 1_000_000,
      Ecf: reserved.ecf,
      TipoEcf: '34',
      RncVendedor: rncVendedor,
      SecuenciaFechaExp: null,
      NotaCreditoInd: notaCreditoInd,
      MontoImpuestoInd: 0,
      TipoIngreso: this.histratosClient.getDefaultIncomeType(),
      CondicionPago: '1',
      FechaLimitePago: nowDate,
      FechaExpedicion: nowDate,
      RncComprador: sale.buyerTaxId ?? undefined,
      NombreNegocioComprador: sanitizeAscii80(
        sale.buyerName ?? sale.clienteNombre ?? 'CONSUMIDOR FINAL',
      ),
      DireccionComprador: sanitizeAscii80(sale.cliente?.direccion ?? 'NT'),
      TipoMoneda: 'DOP',
      TasaIntercambio: 1,
      NcfModificado: sale.ecfNumber,
      NcfFechaModificacion: modifiedDate,
      RazonModificacionId: dto.modificationReasonId,
      RazonModificacionDesc: sanitizeAscii80(dto.modificationReasonDesc),
      MontoTotalFacturado: totalAmount,
      MontoTotalImpuesto: taxAmount,
      Articulos: articulos,
    };

    const originalInvoice = await this.invoiceRepo.findOne({
      where: { saleId: sale.id, ecfNumber: sale.ecfNumber },
      order: { createdAt: 'DESC' },
    });

    const creditNoteRecord = this.invoiceRepo.create({
      saleId: sale.id,
      relatedInvoiceId: originalInvoice?.id ?? null,
      environment: this.histratosClient.getEnvironmentName(),
      companyId: empresaId,
      issuerRnc: rncVendedor,
      ecfType: '34',
      ecfNumber: reserved.ecf,
      sequenceExpiresAt: null,
      buyerTaxId: sale.buyerTaxId ?? null,
      buyerName: payload.NombreNegocioComprador ?? null,
      currency: 'DOP',
      subtotalAmount: round2(totalAmount - taxAmount),
      discountAmount: 0,
      taxAmount,
      totalAmount,
      status: 'RESERVED',
      dgiiStatusName: 'Reservado',
      modifiedEcfNumber: sale.ecfNumber,
      modifiedEcfDate: modifiedDate,
      modificationReasonId: dto.modificationReasonId,
      modificationReasonDesc: dto.modificationReasonDesc,
      creditNoteIndicator: notaCreditoInd,
      requestPayload: payload as unknown as Record<string, unknown>,
      createdByUserId: userId ?? null,
    });
    const savedNote = await this.invoiceRepo.save(creditNoteRecord);

    try {
      const signResult = await this.histratosClient.signInvoice(payload);
      const signed = signResult.responses;
      if (!signed) {
        throw new Error('Histratos no devolvió datos de firma para la Nota de Crédito.');
      }

      savedNote.status = 'PENDING';
      savedNote.dgiiStatusName = 'Pendiente DGII';
      savedNote.statusMessage =
        'Nota de Crédito firmada correctamente, en espera de respuesta DGII.';
      savedNote.securityCode = signed.codigoSeguridad;
      savedNote.signedAt = signed.fecha ? new Date(signed.fecha) : new Date();
      savedNote.qrUrl = signed.qrurl;
      savedNote.xmlContent = signed.xml;
      savedNote.responsePayload = signResult as unknown as Record<string, unknown>;
      return this.invoiceRepo.save(savedNote);
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Error al firmar Nota de Crédito.';
      savedNote.status = 'SIGN_FAILED';
      savedNote.dgiiStatusName = 'Error de firma';
      savedNote.statusMessage = reason;
      await this.invoiceRepo.save(savedNote);
      throw error;
    }
  }

  async syncInvoiceStatus(invoiceId: string): Promise<ElectronicInvoice> {
    const invoice = await this.invoiceRepo.findOne({ where: { id: invoiceId } });
    if (!invoice) {
      throw new NotFoundException(`Comprobante electrónico ${invoiceId} no encontrado.`);
    }

    const rnc = invoice.issuerRnc || this.histratosClient.getConfiguredRnc();
    const statusRes = await this.histratosClient.getInvoiceStatus(rnc, invoice.ecfNumber);

    if (statusRes.status !== null) {
      invoice.dgiiStatusCode = statusRes.status;
      invoice.dgiiStatusName = statusRes.statusName;
      invoice.status = mapDgiiStatusToInternal(statusRes.statusName);
      invoice.statusMessage =
        statusRes.customMessage?.message?.trim() || invoice.statusMessage;
    } else if (statusRes.customMessage?.message) {
      invoice.statusMessage = statusRes.customMessage.message;
    }

    if (!invoice.histratosDocumentId && this.histratosClient.isConfigured()) {
      const docs = await this.histratosClient
        .getDocuments({
          pageIndex: 1,
          pageSize: 5,
          tipoDeFuente: 'E',
          ecf: invoice.ecfNumber,
          idEmpresa: invoice.companyId ?? undefined,
        })
        .catch(() => null);
      const match = docs?.data?.find((d) => d.ecf === invoice.ecfNumber);
      if (match?.idDocumento) {
        invoice.histratosDocumentId = match.idDocumento;
      }
    }

    if (this.histratosClient.isConfigured()) {
      const tracking = await this.histratosClient
        .getTracking({
          idDocumento: invoice.histratosDocumentId ?? undefined,
          ecf: invoice.ecfNumber,
          idEmpresa: invoice.companyId ?? undefined,
        })
        .catch(() => []);
      const latest = tracking[0];
      if (latest) {
        if (latest.idDocumento && !invoice.histratosDocumentId) {
          invoice.histratosDocumentId = latest.idDocumento;
        }
        if (latest.numeroSeguimiento) {
          invoice.trackingNumber = latest.numeroSeguimiento;
        }
        if (typeof latest.secuenciaUsada === 'boolean') {
          invoice.sequenceUsed = latest.secuenciaUsada;
        }
        if (latest.mensaje && !invoice.statusMessage) {
          invoice.statusMessage = latest.mensaje;
        }
      }
    }

    const updated = await this.invoiceRepo.save(invoice);

    if (invoice.saleId && invoice.ecfType !== '34') {
      await this.ventaRepo.update(invoice.saleId, {
        ecfStatus: updated.status,
        ecfStatusName: updated.dgiiStatusName,
        ecfStatusMessage: updated.statusMessage,
        histratosDocumentId: updated.histratosDocumentId,
        ecfTrackingNumber: updated.trackingNumber,
        ecfSequenceUsed: updated.sequenceUsed,
      });
    }

    return updated;
  }

  async syncSaleStatus(saleId: string): Promise<ElectronicInvoice> {
    const sale = await this.ventaRepo.findOne({ where: { id: saleId } });
    if (!sale || !sale.ecfNumber) {
      throw new NotFoundException(
        `La venta ${saleId} no tiene comprobante electrónico emitido.`,
      );
    }

    let invoice = await this.invoiceRepo.findOne({
      where: { saleId: sale.id, ecfNumber: sale.ecfNumber },
      order: { createdAt: 'DESC' },
    });

    if (!invoice) {
      invoice = await this.invoiceRepo.save(
        this.invoiceRepo.create({
          saleId: sale.id,
          environment: this.histratosClient.getEnvironmentName(),
          companyId: this.histratosClient.getConfiguredEmpresaId(),
          issuerRnc: this.histratosClient.getConfiguredRnc(),
          ecfType: sale.ecfType ?? '32',
          ecfNumber: sale.ecfNumber,
          status: (sale.ecfStatus as ElectronicInvoiceStatus) ?? 'PENDING',
          dgiiStatusName: sale.ecfStatusName,
          statusMessage: sale.ecfStatusMessage,
          securityCode: sale.ecfSecurityCode,
          signedAt: sale.ecfSignedAt,
          qrUrl: sale.ecfQrUrl,
          histratosDocumentId: sale.histratosDocumentId,
          trackingNumber: sale.ecfTrackingNumber,
          sequenceUsed: sale.ecfSequenceUsed,
          buyerTaxId: sale.buyerTaxId,
          buyerName: sale.buyerName,
          totalAmount: round2(Number(sale.total || 0)),
          taxAmount: round2(Number(sale.impuesto || 0)),
          subtotalAmount: round2(Number(sale.subtotal || 0)),
          discountAmount: round2(Number(sale.descuento || 0)),
        }),
      );
    }

    return this.syncInvoiceStatus(invoice.id);
  }

  async listInvoices(params: {
    page?: number;
    limit?: number;
    ecfType?: string;
    status?: string;
    search?: string;
  }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(100, Math.max(1, params.limit ?? 20));

    const qb = this.invoiceRepo
      .createQueryBuilder('ei')
      .orderBy('ei.createdAt', 'DESC');

    if (params.ecfType && params.ecfType !== 'all') {
      qb.andWhere('ei.ecfType = :ecfType', { ecfType: params.ecfType });
    }
    if (params.status && params.status !== 'all') {
      qb.andWhere('ei.status = :status', { status: params.status });
    }
    if (params.search?.trim()) {
      const q = `%${params.search.trim()}%`;
      qb.andWhere(
        '(ei.ecfNumber ILIKE :q OR ei.buyerName ILIKE :q OR ei.buyerTaxId ILIKE :q)',
        { q },
      );
    }

    const total = await qb.getCount();
    const data = await qb
      .skip((page - 1) * limit)
      .take(limit)
      .getMany();

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findBySaleId(saleId: string): Promise<ElectronicInvoice[]> {
    return this.invoiceRepo.find({
      where: { saleId },
      order: { createdAt: 'DESC' },
    });
  }

  async downloadInvoicePdf(id: string, formato: 1 | 2 = 1) {
    let invoice = await this.invoiceRepo.findOne({ where: { id } });
    if (!invoice) {
      throw new NotFoundException(`Comprobante ${id} no encontrado.`);
    }
    if (!invoice.histratosDocumentId) {
      invoice = await this.syncInvoiceStatus(invoice.id);
    }
    if (!invoice.histratosDocumentId) {
      throw new BadRequestException(
        `El comprobante ${invoice.ecfNumber} aún no tiene IdDocumento asignado en Histratos. Intenta sincronizar el estado primero.`,
      );
    }
    return this.histratosClient.downloadPrintPdf(
      invoice.histratosDocumentId,
      formato,
      invoice.companyId ?? undefined,
    );
  }

  async downloadSalePdf(saleId: string, formato: 1 | 2 = 1) {
    const sale = await this.ventaRepo.findOne({ where: { id: saleId } });
    if (!sale || !sale.ecfNumber) {
      throw new NotFoundException(`La venta ${saleId} no tiene e-CF.`);
    }
    const invoice = await this.syncSaleStatus(saleId);
    return this.downloadInvoicePdf(invoice.id, formato);
  }

  async downloadInvoiceFile(
    id: string,
    format: 'json' | 'xml1' | 'xml2' = 'xml1',
  ) {
    let invoice = await this.invoiceRepo
      .createQueryBuilder('ei')
      .addSelect('ei.xmlContent')
      .where('ei.id = :id', { id })
      .getOne();

    if (!invoice) {
      throw new NotFoundException(`Comprobante ${id} no encontrado.`);
    }

    if (format === 'xml1' && invoice.xmlContent) {
      return {
        buffer: Buffer.from(invoice.xmlContent, 'utf8'),
        contentType: 'application/xml; charset=utf-8',
        filename: `${invoice.ecfNumber}.xml`,
      };
    }

    if (!invoice.histratosDocumentId) {
      invoice = await this.syncInvoiceStatus(invoice.id);
    }
    if (!invoice.histratosDocumentId) {
      throw new BadRequestException(
        `El comprobante ${invoice.ecfNumber} aún no tiene IdDocumento en Histratos.`,
      );
    }
    return this.histratosClient.downloadInvoiceFile(
      invoice.histratosDocumentId,
      format,
      invoice.companyId ?? undefined,
    );
  }

  async getRemoteDocuments(params: {
    pageIndex?: number;
    pageSize?: number;
    tipoDeFuente?: '' | 'E' | 'R';
    ecf?: string;
    rncEmisor?: string;
    fechaDesde?: string;
    fechaHasta?: string;
  }) {
    return this.histratosClient.getDocuments(params);
  }

  async getRemoteWebhooks() {
    return this.histratosClient.getWebhooksByRnc();
  }

  async configureWebhook(dto: ConfigureHistratosWebhookDto) {
    return this.histratosClient.configureWebhookByRnc({
      tipoEvento: dto.eventType,
      url: dto.url,
      authHeaderName: dto.authHeaderName,
      authSecret: dto.authSecret,
      activo: dto.active,
      incluirPdf: dto.includePdf,
    });
  }

  async testWebhook(dto: TestHistratosWebhookDto) {
    return this.histratosClient.testWebhookConfig({
      tipoEvento: dto.eventType,
      url: dto.url,
      authHeaderName: dto.authHeaderName,
      authSecret: dto.authSecret,
      idDocumento: dto.documentId,
    });
  }

  async getWebhookLogs(limit = 50) {
    return this.webhookLogRepo.find({
      order: { createdAt: 'DESC' },
      take: Math.min(200, Math.max(1, limit)),
    });
  }

  private verifyWebhookHeader(headers: Record<string, string | string[] | undefined>): void {
    const rawSecrets = (
      this.configService.get<string>('HISTRATOS_WEBHOOK_SECRETS') ?? ''
    ).trim();
    if (!rawSecrets) {
      return;
    }

    const configuredHeader = (
      this.configService.get<string>('HISTRATOS_WEBHOOK_AUTH_HEADER') ?? 'X-Api-Key'
    )
      .trim()
      .toLowerCase();

    const headerRaw = headers[configuredHeader];
    const providedSecret = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    if (!providedSecret) {
      throw new UnauthorizedException('Falta header de autenticación de webhook.');
    }

    const providedHash = crypto
      .createHash('sha256')
      .update(providedSecret)
      .digest();

    const candidates = rawSecrets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const matched = candidates.some((candidate) => {
      const candidateHash = crypto
        .createHash('sha256')
        .update(candidate)
        .digest();
      return crypto.timingSafeEqual(providedHash, candidateHash);
    });

    if (!matched) {
      throw new UnauthorizedException('Credencial de webhook inválida.');
    }
  }

  async handleWebhook(
    headers: Record<string, string | string[] | undefined>,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; duplicate?: boolean; test?: boolean; event?: string }> {
    this.verifyWebhookHeader(headers);

    const isTestHeader =
      String(headers['x-backoffice-webhook-test'] ?? '').toLowerCase() === 'true';
    const attemptHeader = String(headers['x-backoffice-webhook-attempt'] ?? '');

    if (isTestHeader || attemptHeader === '0') {
      return { ok: true, test: true, event: String(payload['Evento'] ?? 'Test') };
    }

    const eventHeader = String(
      headers['x-webhook-event'] ?? payload['Evento'] ?? '',
    ).trim();
    const typedPayload = payload as unknown as Partial<HistratosEstatusDgiiWebhookPayload>;

    let dedupKey: string;
    let eventType = 'Unknown';
    let ecfNumber: string | null = null;
    let rnc: string | null = null;
    let histratosDocumentId: number | null = null;
    let status: string | null = null;
    let sequenceUsed: boolean | null = null;

    if (eventHeader === 'EstatusDgii' || typedPayload.Evento === 'EstatusDgii') {
      eventType = 'EstatusDgii';
      ecfNumber = typedPayload.Ecf ?? null;
      rnc = typedPayload.RncEmisor ?? null;
      histratosDocumentId =
        typeof typedPayload.IdDocumento === 'number'
          ? typedPayload.IdDocumento
          : null;
      status = typedPayload.Estado ?? null;
      sequenceUsed =
        typeof typedPayload.SecuenciaUtilizada === 'boolean'
          ? typedPayload.SecuenciaUtilizada
          : null;
      dedupKey = `EstatusDgii:${histratosDocumentId ?? ecfNumber ?? 'none'}:${status ?? 'none'}`;
    } else {
      eventType = eventHeader || 'DocumentoRecibido';
      const ecf = String(payload['Ecf'] ?? payload['ecf'] ?? 'none');
      const rncVendor = String(
        payload['RncVendedor'] ??
          payload['rncVendedor'] ??
          payload['RncEmisor'] ??
          'none',
      );
      ecfNumber = ecf === 'none' ? null : ecf;
      rnc = rncVendor === 'none' ? null : rncVendor;
      dedupKey = `DocumentoRecibido:${rncVendor}:${ecf}`;
    }

    let savedLog: ElectronicInvoiceWebhookLog;
    try {
      savedLog = await this.webhookLogRepo.save(
        this.webhookLogRepo.create({
          dedupKey,
          eventType,
          rnc,
          ecfNumber,
          histratosDocumentId,
          status,
          sequenceUsed,
          payload,
          processed: false,
        }),
      );
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String((error as { code?: unknown }).code)
          : '';
      if (code === '23505') {
        return { ok: true, duplicate: true, event: eventType };
      }
      throw error;
    }

    if (eventType === 'EstatusDgii' && (histratosDocumentId || ecfNumber)) {
      try {
        await this.applyStatusWebhookUpdate(
          typedPayload,
          savedLog.id,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Error procesando webhook EstatusDgii (${dedupKey}): ${msg}`);
        await this.webhookLogRepo.update(savedLog.id, {
          processingError: msg,
        });
      }
    } else {
      await this.webhookLogRepo.update(savedLog.id, { processed: true });
    }

    return { ok: true, event: eventType };
  }

  private async applyStatusWebhookUpdate(
    payload: Partial<HistratosEstatusDgiiWebhookPayload>,
    logId: string,
  ): Promise<void> {
    const idDocumento =
      typeof payload.IdDocumento === 'number' ? payload.IdDocumento : null;
    const ecfNumber = payload.Ecf ?? null;

    let invoice: ElectronicInvoice | null = null;
    if (idDocumento) {
      invoice = await this.invoiceRepo.findOne({
        where: { histratosDocumentId: idDocumento },
      });
    }
    if (!invoice && ecfNumber) {
      invoice = await this.invoiceRepo.findOne({
        where: { ecfNumber },
        order: { createdAt: 'DESC' },
      });
    }

    const internalStatus = mapDgiiStatusToInternal(payload.Estado);
    const messagesText = Array.isArray(payload.Mensajes)
      ? payload.Mensajes.map((m) =>
          [m.Codigo, m.Descripcion].filter(Boolean).join(': '),
        )
          .filter(Boolean)
          .join(' | ')
      : '';

    const exactSequenceUsed =
      payload.SecuenciaUtilizada === false
        ? false
        : typeof payload.SecuenciaUtilizada === 'boolean'
          ? payload.SecuenciaUtilizada
          : null;

    if (invoice) {
      invoice.status = internalStatus;
      invoice.dgiiStatusName = payload.Estado ?? invoice.dgiiStatusName;
      invoice.statusMessage = messagesText || invoice.statusMessage;
      if (idDocumento) {
        invoice.histratosDocumentId = idDocumento;
      }
      if (payload.NumeroRastreo) {
        invoice.trackingNumber = payload.NumeroRastreo;
      }
      if (exactSequenceUsed !== null) {
        invoice.sequenceUsed = exactSequenceUsed;
      }
      await this.invoiceRepo.save(invoice);

      if (invoice.saleId && invoice.ecfType !== '34') {
        await this.ventaRepo.update(invoice.saleId, {
          ecfStatus: invoice.status,
          ecfStatusName: invoice.dgiiStatusName,
          ecfStatusMessage: invoice.statusMessage,
          histratosDocumentId: invoice.histratosDocumentId,
          ecfTrackingNumber: invoice.trackingNumber,
          ecfSequenceUsed: invoice.sequenceUsed,
        });
      }
    }

    await this.webhookLogRepo.update(logId, { processed: true });
  }
}
