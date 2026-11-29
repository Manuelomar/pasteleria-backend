import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { getDRDateBounds, isDateInDRHoy } from '../../utils/date.utils';
import { Repository, Between, Like, MoreThanOrEqual, MoreThan, In } from 'typeorm';
import { Venta } from '../../entities/venta.entity';
import { Producto } from '../../entities/producto.entity';
import { VentaItem } from '../../entities/venta-item.entity';
import { Cliente } from '../../entities/cliente.entity';
import { PaginationDto, PaginatedResponseDto } from '../../common/dto/pagination.dto';
import { AuthUser } from '../../common/interfaces/auth-user.interface';
import { ElectronicInvoicingService } from '../electronic-invoicing/services/electronic-invoicing.service';
import * as QRCode from 'qrcode';

export interface CreateVentaPayload extends Partial<Venta> {
  emitElectronicInvoice?: boolean;
  ecfType?: string | null;
  buyerTaxId?: string | null;
  buyerName?: string | null;
  buyerAddress?: string | null;
  buyerPhone?: string | null;
}

@Injectable()
export class VentasService {
  constructor(
    @InjectRepository(Venta)
    private readonly repo: Repository<Venta>,
    @InjectRepository(Producto)
    private readonly productoRepo: Repository<Producto>,
    @InjectRepository(VentaItem)
    private readonly ventaItemRepo: Repository<VentaItem>,
    @InjectRepository(Cliente)
    private readonly clienteRepo: Repository<Cliente>,
    private readonly electronicInvoicingService: ElectronicInvoicingService,
  ) {}

  findAll() {
    return this.repo.find({ order: { fecha: 'DESC' } });
  }

  getPendientes() {
    return this.repo.find({
      where: [
        { estadoPago: 'pendiente', balance: MoreThan(0) },
        { estadoPago: 'parcial', balance: MoreThan(0) }
      ],
      relations: ['cliente', 'items'],
      order: { fecha: 'ASC' },
    });
  }

  async getPendientesPaged(paginationDto: PaginationDto, search?: string): Promise<PaginatedResponseDto<Venta>> {
    const { pageNumber = 1, pageSize = 10 } = paginationDto;
    const skip = (pageNumber - 1) * pageSize;

    const query = this.repo.createQueryBuilder('venta')
      .leftJoinAndSelect('venta.cliente', 'cliente')
      .leftJoinAndSelect('venta.items', 'items')
      .where('(venta.estadoPago = :pendiente OR venta.estadoPago = :parcial)', { pendiente: 'pendiente', parcial: 'parcial' })
      .andWhere('venta.balance > 0');

    if (search) {
      query.andWhere(
        '(venta.factura ILIKE :search OR cliente.nombre ILIKE :search OR venta.clienteNombre ILIKE :search)',
        { search: `%${search}%` }
      );
    }

    query.orderBy('venta.fecha', 'ASC');
    query.skip(skip).take(pageSize);

    const [items, total] = await query.getManyAndCount();

    return {
        data: items,
        total,
        page: Number(pageNumber),
        pageSize: Number(pageSize),
        totalPages: Math.ceil(total / pageSize)
    };
  }

  async findAllPaged(paginationDto: PaginationDto, fecha?: string): Promise<PaginatedResponseDto<Venta>> {
    const { pageNumber = 1, pageSize = 10 } = paginationDto;
    const skip = (pageNumber - 1) * pageSize;

    const query = this.repo.createQueryBuilder('venta')
      .leftJoinAndSelect('venta.items', 'items')
      .orderBy('venta.fecha', 'DESC');

    if (fecha) {
      const { startDate, endDate } = getDRDateBounds(fecha);
      query.andWhere('venta.fecha >= :startDate AND venta.fecha <= :endDate', { startDate, endDate });
    }

    const [data, total] = await query.skip(skip).take(pageSize).getManyAndCount();

    return new PaginatedResponseDto<Venta>(data, total, pageNumber, pageSize);
  }

  async getResumenCaja(fecha: string) {
    const { startDate, endDate } = getDRDateBounds(fecha);

    const query = this.repo.createQueryBuilder('venta')
      .select('venta.metodoPago', 'metodoPago')
      .addSelect('SUM(venta.total)', 'total')
      .addSelect('COUNT(venta.id)', 'cantidad')
      .where('venta.fecha >= :startDate AND venta.fecha <= :endDate', { startDate, endDate })
      .groupBy('venta.metodoPago');

    const result = await query.getRawMany();
    
    let efectivo = 0;
    let tarjeta = 0;
    let transferencia = 0;
    let totalGeneral = 0;
    let cantidadGeneral = 0;

    result.forEach(row => {
      const totalNum = Number(row.total);
      const countNum = Number(row.cantidad);
      if (row.metodoPago === 'efectivo') efectivo += totalNum;
      if (row.metodoPago === 'tarjeta') tarjeta += totalNum;
      if (row.metodoPago === 'transferencia') transferencia += totalNum;
      totalGeneral += totalNum;
      cantidadGeneral += countNum;
    });

    return {
      efectivo,
      tarjeta,
      transferencia,
      total: totalGeneral,
      cantidad: cantidadGeneral,
    };
  }

  async getReporteHistorico() {
    const result = await this.repo.createQueryBuilder('venta')
      .select('SUM(venta.total)', 'total')
      .addSelect('COUNT(venta.id)', 'cantidad')
      .getRawOne();

    return {
      total: Number(result?.total || 0),
      cantidad: Number(result?.cantidad || 0),
    };
  }

  async getTopProductos(paginationDto: PaginationDto) {
    const { pageNumber = 1, pageSize = 10 } = paginationDto;
    const skip = (pageNumber - 1) * pageSize;

    // We query venta_items, group by nombre and productoId, sum cantidad and price
    const query = this.ventaItemRepo.createQueryBuilder('item')
      .select('item.nombre', 'nombre')
      .addSelect('item.productoId', 'productoId')
      .addSelect('SUM(item.cantidad)', 'cantidad')
      .addSelect('SUM(item.cantidad * item.precio)', 'total')
      .groupBy('item.nombre')
      .addGroupBy('item.productoId');

    const dataRaw = await query.getRawMany();
    
    // Sort en memoria para asegurar que SUM y strings de Postgres no afecten el sort, además de sort secundario determinista
    const dataFormatted = dataRaw.map(r => ({
      nombre: r.nombre,
      productoId: r.productoId,
      cantidad: Number(r.cantidad || 0),
      total: Number(r.total || 0),
    }));

    dataFormatted.sort((a, b) => {
      if (b.cantidad !== a.cantidad) {
        return b.cantidad - a.cantidad;
      }
      return a.nombre.localeCompare(b.nombre);
    });

    const total = dataFormatted.length;
    const data = dataFormatted.slice(skip, skip + pageSize);

    return {
      data,
      total,
      page: pageNumber,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  async getHistorialProductos(
    desde?: string, 
    hasta?: string, 
    productoId?: string, 
    pageNumber: number = 1, 
    pageSize: number = 10, 
    estadoPagoFilter?: string, 
    ventaSearch?: string,
    sucursalId?: string,
    user?: AuthUser,
  ) {
    let targetSucursalId: string | null = null;
    if (user && user.role !== 'superadmin') {
      targetSucursalId = user.sucursalId || null;
    } else if (sucursalId && sucursalId !== 'todas') {
      targetSucursalId = sucursalId;
    }

    const skip = (pageNumber - 1) * pageSize;

    const query = this.ventaItemRepo.createQueryBuilder('item')
      .leftJoinAndSelect('item.venta', 'venta')
      .leftJoinAndSelect('venta.cliente', 'cliente')
      .orderBy('venta.fecha', 'DESC');

    if (targetSucursalId) {
      query.andWhere('venta.sucursalId = :targetSucursalId', { targetSucursalId });
    }

    if (desde) {
      const startDate = getDRDateBounds(desde).startDate;
      query.andWhere('venta.fecha >= :startDate', { startDate });
    }
    if (hasta) {
      const endDate = getDRDateBounds(hasta).endDate;
      query.andWhere('venta.fecha <= :endDate', { endDate });
    }
    if (productoId && productoId !== 'all' && productoId !== '') {
      const ids = productoId.split(',');
      query.andWhere('item.productoId IN (:...ids)', { ids });
    }
    if (ventaSearch && ventaSearch.trim() !== '') {
      const search = `%${ventaSearch.trim()}%`;
      query.andWhere(
        '(LOWER(venta.factura) LIKE LOWER(:search) OR LOWER(COALESCE(cliente.nombre, venta.clienteNombre, \'\')) LIKE LOWER(:search))',
        { search },
      );
    }

    if (estadoPagoFilter === 'pagadas') {
      query.andWhere('venta.estadoPago IN (:...estados)', { estados: ['pagado', 'parcial'] });
    } else if (estadoPagoFilter === 'pendientes') {
      query.andWhere('venta.estadoPago = :estado', { estado: 'pendiente' });
    }

    const [items, total] = await query.skip(skip).take(pageSize).getManyAndCount();

    // Get overall totals for the filtered data without pagination
    const totalsQuery = this.ventaItemRepo.createQueryBuilder('item')
      .leftJoin('item.venta', 'venta')
      .leftJoin('venta.cliente', 'cliente');

    if (targetSucursalId) {
      totalsQuery.andWhere('venta.sucursalId = :targetSucursalId', { targetSucursalId });
    }

    if (desde) {
      const startDate = getDRDateBounds(desde).startDate;
      totalsQuery.andWhere('venta.fecha >= :startDate', { startDate });
    }
    if (hasta) {
      const endDate = getDRDateBounds(hasta).endDate;
      totalsQuery.andWhere('venta.fecha <= :endDate', { endDate });
    }
    if (productoId && productoId !== 'all' && productoId !== '') {
      const ids = productoId.split(',');
      totalsQuery.andWhere('item.productoId IN (:...ids)', { ids });
    }
    if (ventaSearch && ventaSearch.trim() !== '') {
      const search = `%${ventaSearch.trim()}%`;
      totalsQuery.andWhere(
        '(LOWER(venta.factura) LIKE LOWER(:search) OR LOWER(COALESCE(cliente.nombre, venta.clienteNombre, \'\')) LIKE LOWER(:search))',
        { search },
      );
    }
    if (estadoPagoFilter === 'pagadas') {
      totalsQuery.andWhere('venta.estadoPago IN (:...estados)', { estados: ['pagado', 'parcial'] });
    } else if (estadoPagoFilter === 'pendientes') {
      totalsQuery.andWhere('venta.estadoPago = :estado', { estado: 'pendiente' });
    }
    
    totalsQuery.select('SUM(item.cantidad)', 'overallCantidad')
    .addSelect(
      `SUM(item.cantidad * item.precio * 
        CASE 
          WHEN venta.metodoPago IN ('uberEats', 'pedidosYa') THEN (COALESCE(venta.total, 0) / COALESCE(NULLIF(venta.subtotal, 0), 1))
          ELSE (1 - (COALESCE(venta.descuento, 0) / COALESCE(NULLIF(venta.subtotal, 0), 1)))
        END * 
        CASE 
          WHEN venta.estadoPago = 'pendiente' THEN 0 
          WHEN venta.estadoPago = 'parcial' THEN (venta.montoPagado / COALESCE(NULLIF(venta.total, 0), 1)) 
          ELSE 1 
        END)`, 'overallTotal'
    )
    .addSelect(
      `SUM(item.cantidad * (
        (item.precio * CASE 
          WHEN venta.metodoPago IN ('uberEats', 'pedidosYa') THEN (COALESCE(venta.total, 0) / COALESCE(NULLIF(venta.subtotal, 0), 1))
          ELSE (1 - (COALESCE(venta.descuento, 0) / COALESCE(NULLIF(venta.subtotal, 0), 1)))
        END) - COALESCE(item.precioCosto, 0)
      ) * CASE 
        WHEN venta.estadoPago = 'pendiente' THEN 0 
        WHEN venta.estadoPago = 'parcial' THEN (venta.montoPagado / COALESCE(NULLIF(venta.total, 0), 1)) 
        ELSE 1 
      END)`, 'overallGanancia'
    );
               
    const totalsResult = await totalsQuery.getRawOne();

    const data = items.map(item => {
      let ratio = 1;
      if (item.venta?.estadoPago === 'pendiente') ratio = 0;
      else if (item.venta?.estadoPago === 'parcial') {
        const totalVenta = Number(item.venta.total) || 1;
        ratio = totalVenta > 0 ? (Number(item.venta.montoPagado) || 0) / totalVenta : 0;
      }

      let nombreCliente = item.venta?.cliente?.nombre || item.venta?.clienteNombre || 'Consumidor Final';
      if (item.venta?.metodoPago === 'uberEats') {
        nombreCliente = `UberEats - ${nombreCliente === 'Consumidor Final' ? 'Cliente' : nombreCliente}`;
      } else if (item.venta?.metodoPago === 'pedidosYa') {
        nombreCliente = `Pedidos Ya - ${nombreCliente === 'Consumidor Final' ? 'Cliente' : nombreCliente}`;
      }

      let discountRatio = 1;
      const ventaSubtotal = Number(item.venta?.subtotal) || 0;
      const ventaTotal = Number(item.venta?.total) || 0;
      const ventaDescuento = Number(item.venta?.descuento) || 0;
      
      if (item.venta?.metodoPago === 'uberEats' || item.venta?.metodoPago === 'pedidosYa') {
        if (ventaSubtotal > 0) {
          discountRatio = ventaTotal / ventaSubtotal;
        }
      } else if (ventaSubtotal > 0 && ventaDescuento > 0) {
        discountRatio = (ventaSubtotal - ventaDescuento) / ventaSubtotal;
      }

      const precioOriginal = Number(item.precio);
      const totalAjustado = precioOriginal * discountRatio;

      return {
        id: item.id,
        fecha: item.venta?.fecha,
        factura: item.venta?.factura,
        clienteNombre: nombreCliente,
        producto: item.nombre,
        productoId: item.productoId,
        cantidad: Number(item.cantidad),
        precio: precioOriginal,
        total: Number(item.cantidad) * totalAjustado,
      };
    });

    return {
      data,
      total,
      page: pageNumber,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      overallCantidad: Number(totalsResult?.overallCantidad || 0),
      overallTotal: Number(totalsResult?.overallTotal || 0),
      overallGanancia: Number(totalsResult?.overallGanancia || 0),
    };
  }

  async getHistorialVentas(
    desde?: string,
    hasta?: string,
    estadoPagoFilter?: string,
    ventaSearch?: string,
    pageNumber: number = 1,
    pageSize: number = 20,
    sucursalId?: string,
    user?: AuthUser,
  ) {
    let targetSucursalId: string | null = null;
    if (user && user.role !== 'superadmin') {
      targetSucursalId = user.sucursalId || null;
    } else if (sucursalId && sucursalId !== 'todas') {
      targetSucursalId = sucursalId;
    }

    const skip = (pageNumber - 1) * pageSize;

    const query = this.repo.createQueryBuilder('venta')
      .leftJoinAndSelect('venta.cliente', 'cliente')
      .leftJoinAndSelect('venta.items', 'items')
      .orderBy('venta.fecha', 'DESC');

    if (targetSucursalId) {
      query.andWhere('venta.sucursalId = :targetSucursalId', { targetSucursalId });
    }

    if (desde) {
      const startDate = getDRDateBounds(desde).startDate;
      query.andWhere('venta.fecha >= :startDate', { startDate });
    }
    if (hasta) {
      const endDate = getDRDateBounds(hasta).endDate;
      query.andWhere('venta.fecha <= :endDate', { endDate });
    }
    if (estadoPagoFilter === 'pagadas') {
      query.andWhere('venta.estadoPago IN (:...estados)', { estados: ['pagado', 'parcial'] });
    } else if (estadoPagoFilter === 'pendientes') {
      query.andWhere('venta.estadoPago = :estado', { estado: 'pendiente' });
    }
    if (ventaSearch && ventaSearch.trim() !== '') {
      const search = `%${ventaSearch.trim()}%`;
      query.andWhere(
        "(LOWER(venta.factura) LIKE LOWER(:search) OR LOWER(COALESCE(cliente.nombre, venta.clienteNombre, '')) LIKE LOWER(:search))",
        { search },
      );
    }

    const [ventas, total] = await query.skip(skip).take(pageSize).getManyAndCount();

    const data = ventas.map(v => {
      const clienteNombre = v.metodoPago === 'uberEats'
        ? `UberEats - ${v.cliente?.nombre ?? v.clienteNombre ?? 'Cliente'}`
        : (v.cliente?.nombre ?? v.clienteNombre ?? 'Consumidor Final');

      const totalItems = v.items?.reduce((sum, it) => sum + Number(it.cantidad), 0) ?? 0;

      return {
        id: v.id,
        fecha: v.fecha,
        factura: v.factura,
        clienteNombre,
        totalItems,
        subtotal: Number(v.subtotal),
        descuento: Number(v.descuento),
        impuesto: Number(v.impuesto),
        total: Number(v.total),
        metodoPago: v.metodoPago,
        estadoPago: v.estadoPago,
        montoPagado: Number(v.montoPagado),
        balance: Number(v.balance),
        isElectronicInvoice: Boolean(v.isElectronicInvoice),
        ecfType: v.ecfType ?? null,
        ecfNumber: v.ecfNumber ?? null,
        ecfStatus: v.ecfStatus ?? null,
        ecfStatusName: v.ecfStatusName ?? null,
        ecfStatusMessage: v.ecfStatusMessage ?? null,
        ecfSecurityCode: v.ecfSecurityCode ?? null,
        ecfSignedAt: v.ecfSignedAt ?? null,
        ecfQrUrl: v.ecfQrUrl ?? null,
        histratosDocumentId: v.histratosDocumentId ?? null,
        ecfSequenceUsed: v.ecfSequenceUsed ?? null,
        buyerTaxId: v.buyerTaxId ?? null,
        buyerName: v.buyerName ?? null,
      };
    });

    // Totales globales para el resumen
    const totalsRaw = await this.repo.createQueryBuilder('venta')
      .leftJoin('venta.cliente', 'cliente')
      .select('SUM(venta.total)', 'overallTotal')
      .where((() => {
        const conds: string[] = [];
        if (desde) conds.push('venta.fecha >= :startDate');
        if (hasta) conds.push('venta.fecha <= :endDate');
        if (estadoPagoFilter === 'pagadas') conds.push("venta.estadoPago IN ('pagado', 'parcial')");
        else if (estadoPagoFilter === 'pendientes') conds.push("venta.estadoPago = 'pendiente'");
        if (ventaSearch && ventaSearch.trim() !== '') {
          conds.push("(LOWER(venta.factura) LIKE LOWER(:search) OR LOWER(COALESCE(cliente.nombre, venta.clienteNombre, '')) LIKE LOWER(:search))");
        }
        return conds.length > 0 ? conds.join(' AND ') : '1=1';
      })(), {
        ...(desde ? { startDate: getDRDateBounds(desde).startDate } : {}),
        ...(hasta ? { endDate: getDRDateBounds(hasta).endDate } : {}),
        ...(ventaSearch?.trim() ? { search: `%${ventaSearch.trim()}%` } : {}),
      })
      .getRawOne();

    return {
      data,
      total,
      page: pageNumber,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      overallTotal: Number(totalsRaw?.overallTotal || 0),
    };
  }

  findOne(id: string) {
    return this.repo.findOne({ where: { id } });
  }

  async create(payload: CreateVentaPayload, user?: AuthUser) {
    const {
      emitElectronicInvoice,
      ecfType,
      buyerTaxId,
      buyerName,
      buyerAddress,
      buyerPhone,
      ...data
    } = payload;
    const isPlatformSale =
      data.metodoPago === 'uberEats' || data.metodoPago === 'pedidosYa';
    const isElectronicEcf = Boolean(
      emitElectronicInvoice && (ecfType === '31' || ecfType === '32'),
    );
    if (isElectronicEcf && isPlatformSale) {
      throw new BadRequestException(
        'Las ventas de UberEats y PedidosYa no emiten comprobante fiscal e-CF desde el sistema.',
      );
    }
    if (isElectronicEcf) {
      const subtotalValue = Number(data.subtotal || 0);
      const discountValue = Number(data.descuento || 0);
      const netBase = Math.max(0, subtotalValue - discountValue);
      if (netBase > 0 && Number(data.impuesto || 0) <= 0) {
        throw new BadRequestException(
          'Los comprobantes electrónicos E31 y E32 requieren aplicar el 18% de ITBIS.',
        );
      }
    }
    if (!data.factura) {
      data.factura = `FAC-${Date.now()}`;
    }
    if (!data.fecha) {
      data.fecha = new Date();
    }
    if (user) {
      if (!data.cajeroId) {
        data.cajeroId = user.id;
      }
      if (!data.sucursalId && user.sucursalId) {
        data.sucursalId = user.sucursalId;
      }
    }

    // Si aún no tiene sucursalId, obtenerla del primer producto de la venta
    if (!data.sucursalId && data.items && data.items.length > 0) {
      for (const item of data.items) {
        if (item.productoId) {
          const producto = await this.productoRepo.findOne({ where: { id: item.productoId } });
          if (producto?.sucursalId) {
            data.sucursalId = producto.sucursalId;
            break;
          }
        }
      }
    }
    
    // Resolver productoId válido y poblar precioCosto antes de guardar
    if (data.items && data.items.length > 0) {
      for (const item of data.items) {
        let producto = item.productoId
          ? await this.productoRepo.findOne({ where: { id: item.productoId } })
          : null;

        if (!producto && item.nombre) {
          const fallbackQb = this.productoRepo
            .createQueryBuilder('p')
            .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: item.nombre.trim() })
            .andWhere('p.proveedorId IS NULL');
          if (data.sucursalId) {
            fallbackQb.andWhere('p.sucursalId = :sucursalId', { sucursalId: data.sucursalId });
          }
          producto = await fallbackQb.orderBy('p.createdAt', 'ASC').getOne();
        }

        if (producto) {
          item.productoId = producto.id;
          item.precioCosto = Number(producto.precioCosto || 0);
        } else {
          item.productoId = null;
          item.precioCosto = 0;
        }
      }
    }

    const entity = this.repo.create(data);
    const savedVenta = await this.repo.save(entity);

    // Descontar inventario
    if (data.items && data.items.length > 0) {
      for (const item of data.items) {
        if (item.productoId) {
          const producto = await this.productoRepo.findOne({ where: { id: item.productoId } });
          if (producto) {
            if (producto.contable !== false) {
              producto.cantidad = Math.max(0, (producto.cantidad || 0) - item.cantidad);
              if (producto.cantidad <= 0) {
                producto.disponible = false;
              }
            }
            producto.vendidos = (producto.vendidos || 0) + item.cantidad;
            
            await this.productoRepo.save(producto);
          }
        }
      }
    }

    if (emitElectronicInvoice && (ecfType === '31' || ecfType === '32')) {
      try {
        await this.electronicInvoicingService.emitForSale(
          savedVenta.id,
          {
            ecfType,
            buyerTaxId: buyerTaxId ?? undefined,
            buyerName: buyerName ?? undefined,
            buyerAddress: buyerAddress ?? undefined,
            buyerPhone: buyerPhone ?? undefined,
          },
          user?.id,
        );
        const refreshed = await this.findOne(savedVenta.id);
        return refreshed ?? savedVenta;
      } catch (error) {
        const reason =
          error instanceof Error
            ? error.message
            : 'No se pudo emitir el e-CF ante Histratos.';
        const refreshed = await this.findOne(savedVenta.id);
        return {
          ...(refreshed ?? savedVenta),
          ecfError: reason,
        };
      }
    }

    return savedVenta;
  }

  async update(id: string, data: Partial<Venta>) {
    await this.repo.update(id, data);
    return this.findOne(id);
  }

  async remove(id: string) {
    await this.repo.delete(id);
    return { deleted: true };
  }

  async getDashboardMetrics(
    fechaInicio?: string, 
    fechaFin?: string, 
    filterType: string = 'hoy',
    sucursalId?: string,
    user?: AuthUser,
  ) {
    // Multi-sucursal scoping:
    // Only superadmin can view metrics of all branches or choose a specific branch.
    // Any other user (e.g. branch admin) is strictly restricted to their assigned branch.
    let targetSucursalId: string | null = null;
    if (user && user.role !== 'superadmin') {
      targetSucursalId = user.sucursalId || null;
    } else if (sucursalId && sucursalId !== 'todas') {
      targetSucursalId = sucursalId;
    }

    const now = new Date();
    const currentDRTimeMs = now.getTime() - (4 * 3600000);
    const currentDRDate = new Date(currentDRTimeMs);
    const currentYear = currentDRDate.getUTCFullYear();
    const currentMonth = currentDRDate.getUTCMonth();
    
    // startOfWeek: lunes de la semana actual
    const currentDayOfWeek = currentDRDate.getUTCDay(); // 0 (Dom) a 6 (Sab)
    const daysToMonday = currentDayOfWeek === 0 ? 6 : currentDayOfWeek - 1;
    const startOfWeekDR = new Date(currentDRTimeMs - (daysToMonday * 24 * 3600000));
    const startOfWeek = new Date(Date.UTC(startOfWeekDR.getUTCFullYear(), startOfWeekDR.getUTCMonth(), startOfWeekDR.getUTCDate(), 4, 0, 0, 0));
    
    const startOfYear = new Date(Date.UTC(currentYear, 0, 1, 4, 0, 0, 0));

    // Fetch necessary data
    // To optimize, we fetch sales for the current year OR up to startOfWeek if the year just started
    const minDate = startOfWeek < startOfYear ? startOfWeek : startOfYear;
    
    let queryOptions: any = {
      where: { 
        fecha: MoreThanOrEqual(minDate),
        ...(targetSucursalId ? { sucursalId: targetSucursalId } : {})
      },
      relations: ['items'],
      order: { fecha: 'DESC' }
    };
    
    // Fetch base sales for default metrics
    let ventasBase = await this.repo.find(queryOptions);
    
    // Fetch custom sales if requested and they fall outside our base range
    let ventasCustom = [];
    let customStart: Date, customEnd: Date;
    if (fechaInicio && fechaFin) {
       const boundsInicio = getDRDateBounds(fechaInicio);
       const boundsFin = getDRDateBounds(fechaFin);
       customStart = boundsInicio.startDate;
       customEnd = boundsFin.endDate;
       
       if (customStart < minDate) {
           ventasCustom = await this.repo.find({
               where: { 
                 fecha: Between(customStart, customEnd),
                 ...(targetSucursalId ? { sucursalId: targetSucursalId } : {})
               },
               relations: ['items']
           });
       }
    }
    
    const allVentasConsidered = [...ventasBase];
    ventasCustom.forEach(vc => {
        if (!allVentasConsidered.find(v => v.id === vc.id)) {
            allVentasConsidered.push(vc);
        }
    });

    const productos = await this.productoRepo.find(
      targetSucursalId ? { where: { sucursalId: targetSucursalId } } : {}
    );
    
    const getRatio = (v: any) => {
      if (v.estadoPago === 'pendiente') return 0;
      if (v.estadoPago === 'parcial') {
        const totalVenta = Number(v.total) || 1;
        return totalVenta > 0 ? (Number(v.montoPagado) || 0) / totalVenta : 0;
      }
      return 1;
    };

    const createEmptyStats = () => ({ ventas: 0, ganancia: 0, itbis: 0, sinItbis: 0, ordenes: 0 });
    const hoy = createEmptyStats();
    const semana = createEmptyStats();
    const mes = createEmptyStats();
    const anio = createEmptyStats();
    const custom = createEmptyStats();

    allVentasConsidered.forEach(v => {
      const date = new Date(v.fecha);
      const drTimeMs = date.getTime() - (4 * 3600000);
      const drDate = new Date(drTimeMs);
      
      const isHoy = isDateInDRHoy(date);
      // today equivalent for comparison is currentDRTimeMs
      const isSemana = date >= startOfWeek; // Since minDate is bounded
      const isMes = drDate.getUTCFullYear() === currentYear && drDate.getUTCMonth() === currentMonth;
      const isAnio = drDate.getUTCFullYear() === currentYear;

      const ratio = getRatio(v);

      let ventaCosto = 0;
      if (v.items) {
          v.items.forEach(item => {
            ventaCosto += (Number(item.precioCosto) || 0) * Number(item.cantidad);
          });
      }
      
      const sub = (Number(v.subtotal) || 0) * ratio;
      const imp = (Number(v.impuesto) || 0) * ratio;
      const desc = (Number(v.descuento) || 0) * ratio;
      // Para UberEats y Pedidos Ya el ingreso real es venta.total (ya lleva descontada la comisión de la plataforma).
      // Para el resto: subtotal - descuento.
      const ingresoVenta = (v.metodoPago === 'uberEats' || v.metodoPago === 'pedidosYa')
        ? (Number(v.total) || 0) * ratio
        : sub - desc;
      const ganancia = ingresoVenta - (ventaCosto * ratio);
      const vTotal = (Number(v.total) || 0) * ratio;
      const subNeto = vTotal - imp;

      if (isHoy) {
        hoy.ventas += vTotal;
        hoy.ganancia += ganancia;
        hoy.itbis += imp;
        hoy.sinItbis += subNeto;
        hoy.ordenes += 1;
      }
      if (isSemana) {
        semana.ventas += vTotal;
        semana.ganancia += ganancia;
        semana.itbis += imp;
        semana.sinItbis += subNeto;
        semana.ordenes += 1;
      }
      if (isMes) {
        mes.ventas += vTotal;
        mes.ganancia += ganancia;
        mes.itbis += imp;
        mes.sinItbis += subNeto;
        mes.ordenes += 1;
      }
      if (isAnio) {
        anio.ventas += vTotal;
        anio.ganancia += ganancia;
        anio.itbis += imp;
        anio.sinItbis += subNeto;
        anio.ordenes += 1;
      }

      if (customStart && customEnd) {
        if (date >= customStart && date <= customEnd) {
          custom.ventas += vTotal;
          custom.ganancia += ganancia;
          custom.itbis += imp;
          custom.sinItbis += subNeto;
          custom.ordenes += 1;
        }
      }
    });

    const stats = { hoy, semana, mes, anio, custom };

    let chartVentas = allVentasConsidered;
    if (filterType === 'hoy') {
        chartVentas = allVentasConsidered.filter(v => isDateInDRHoy(new Date(v.fecha)));
    } else if (filterType === 'semana') {
        chartVentas = allVentasConsidered.filter(v => new Date(v.fecha) >= startOfWeek);
    } else if (filterType === 'mes') {
        chartVentas = allVentasConsidered.filter(v => {
           const drDate = new Date(new Date(v.fecha).getTime() - (4 * 3600000));
           return drDate.getUTCFullYear() === currentYear && drDate.getUTCMonth() === currentMonth;
        });
    } else if (filterType === 'anio') {
        chartVentas = allVentasConsidered.filter(v => {
           const drDate = new Date(new Date(v.fecha).getTime() - (4 * 3600000));
           return drDate.getUTCFullYear() === currentYear;
        });
    } else if (filterType === 'custom' && customStart && customEnd) {
        chartVentas = allVentasConsidered.filter(v => {
           const d = new Date(v.fecha);
           return d >= customStart && d <= customEnd;
        });
    }

    // Ventas Semanales (lunes a domingo de la semana actual)
    const days = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
    const ventasSemanales = [];
    for (let i = 0; i <= 6; i++) {
      const d = new Date(startOfWeekDR.getTime() + (i * 24 * 3600000));
      const drYear = d.getUTCFullYear();
      const drMonth = String(d.getUTCMonth() + 1).padStart(2, '0');
      const drDay = String(d.getUTCDate()).padStart(2, '0');
      const dateStr = `${drYear}-${drMonth}-${drDay}`;
      
      const sum = allVentasConsidered
        .filter(v => {
          const vDrMs = new Date(v.fecha).getTime() - (4 * 3600000);
          const vDrD = new Date(vDrMs);
          const vDateStr = `${vDrD.getUTCFullYear()}-${String(vDrD.getUTCMonth() + 1).padStart(2, '0')}-${String(vDrD.getUTCDate()).padStart(2, '0')}`;
          return vDateStr === dateStr;
        })
        .reduce((s, v) => s + ((Number(v.total) || 0) * getRatio(v)), 0);
      ventasSemanales.push({ dia: days[d.getUTCDay()], ventas: sum });
    }

    // Ventas Mensuales
    const months = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
    const ventasMensuales = months.map(mes => ({ mes, ventas: 0, subtotal: 0, impuesto: 0 }));
    
    allVentasConsidered.forEach(v => {
      const date = new Date(v.fecha);
      const drTimeMs = date.getTime() - (4 * 3600000);
      const drDate = new Date(drTimeMs);
      if (drDate.getUTCFullYear() === currentYear) {
        const monthIndex = drDate.getUTCMonth();
        const ratio = getRatio(v);
        const vTotal = (Number(v.total) || 0) * ratio;
        const imp = (Number(v.impuesto) || 0) * ratio;
        const subNeto = vTotal - imp;
        
        ventasMensuales[monthIndex].ventas += vTotal;
        ventasMensuales[monthIndex].subtotal += subNeto;
        ventasMensuales[monthIndex].impuesto += imp;
      }
    });

    // Categorias
    const colorsCat: Record<string, string> = {
      Dulce: "var(--color-chart-1)",
      Salado: "var(--color-chart-2)",
      Bebida: "var(--color-chart-3)",
    };
    const catMap: Record<string, number> = { Dulce: 0, Salado: 0, Bebida: 0 };
    chartVentas.forEach(v => {
      if (v.items) {
          v.items.forEach(item => {
            const prod = productos.find(p => p.id === item.productoId);
            if (prod) {
              const cat = prod.tipo === "dulce" ? "Dulce" : prod.tipo === "salado" ? "Salado" : "Bebida";
              catMap[cat] += Number(item.precio) * Number(item.cantidad) * getRatio(v);
            }
          });
      }
    });
    const ventasPorCategoria = Object.keys(catMap).map(k => ({
      categoria: k,
      valor: catMap[k],
      fill: colorsCat[k] || "var(--color-chart-1)"
    })).filter(x => x.valor > 0);

    // Metodos Pago
    const colorsMet: Record<string, string> = {
      Efectivo: "var(--color-chart-1)",
      Tarjeta: "var(--color-chart-2)",
      Transferencia: "var(--color-chart-3)",
      UberEats: "var(--color-chart-4)",
      PedidosYa: "var(--color-chart-5)",
    };
    const mapMet: Record<string, number> = { Efectivo: 0, Tarjeta: 0, Transferencia: 0, UberEats: 0, PedidosYa: 0 };
    
    chartVentas.forEach(v => {
      const met = v.metodoPago === "efectivo" ? "Efectivo" : 
                  v.metodoPago === "tarjeta" ? "Tarjeta" : 
                  v.metodoPago === "uberEats" ? "UberEats" : 
                  v.metodoPago === "pedidosYa" ? "PedidosYa" : "Transferencia";
      mapMet[met] += (Number(v.total) || 0) * getRatio(v);
    });
    const metodosPago = Object.keys(mapMet).map(k => ({
      metodo: k,
      valor: mapMet[k],
      fill: colorsMet[k] || "var(--color-chart-1)"
    })).filter(x => x.valor > 0);

    const masVendidos = [...productos].sort((a, b) => Number(b.vendidos) - Number(a.vendidos)).slice(0, 5);
    const productosDisp = productos.filter((p) => p.disponible).length;
    
    // Por Cobrar
    const pendientes = await this.repo.find({
      where: targetSucursalId
        ? [
            { estadoPago: 'pendiente', sucursalId: targetSucursalId },
            { estadoPago: 'parcial', sucursalId: targetSucursalId },
          ]
        : [
            { estadoPago: 'pendiente' },
            { estadoPago: 'parcial' },
          ]
    });
    const porCobrar = pendientes.reduce((s, v) => s + Number(v.balance || 0), 0);

    // Ultimas ventas
    const ventasRecientes = await this.repo.find({
        where: targetSucursalId ? { sucursalId: targetSucursalId } : {},
        order: { fecha: 'DESC' },
        take: 5,
        relations: ['cliente', 'items']
    });

    return {
        stats,
        ventasSemanales,
        ventasMensuales,
        ventasPorCategoria,
        metodosPago,
        masVendidos,
        productosDisp,
        porCobrar,
        ventasRecientes
    };
  }

  async getInvoiceHtml(id: string): Promise<string> {
    const venta = await this.repo.findOne({
      where: { id },
      relations: ['cliente', 'items', 'items.producto'],
    });
    
    if (!venta) {
      return `<html><body><h1>Venta no encontrada</h1></body></html>`;
    }
    const formatCurrency = (n: number) => 'RD$ ' + new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
    const hasEcfQr = Boolean(venta.ecfNumber && venta.ecfQrUrl && venta.ecfSecurityCode);
    const qrDataUrl =
      hasEcfQr && venta.ecfQrUrl
        ? await QRCode.toDataURL(venta.ecfQrUrl).catch(() => null)
        : null;
    const ecfTitle =
      venta.ecfType === '31'
        ? 'FACTURA DE CRÉDITO FISCAL ELECTRÓNICA (E31)'
        : venta.ecfType === '32'
          ? 'FACTURA DE CONSUMO ELECTRÓNICA (E32)'
          : venta.ecfType === '34'
            ? 'NOTA DE CRÉDITO ELECTRÓNICA (E34)'
            : null;
    
    return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Factura ${venta.factura}</title>
  <style>
    @page {
      margin: 0;
    }
    @media print {
      body {
        margin: 0;
        padding: 5mm;
      }
    }
    body {
      font-family: 'Courier New', Courier, monospace;
      font-size: 12px;
      line-height: 1.4;
      width: 280px;
      margin: 0 auto;
      padding: 10px;
      color: #000;
    }
    .text-center { text-align: center; }
    .text-right { text-align: right; }
    .text-left { text-align: left; }
    .font-bold { font-weight: bold; }
    .header { margin-bottom: 15px; }
    .header h1 { font-size: 16px; margin: 0 0 5px 0; text-transform: uppercase; }
    .info { margin-bottom: 10px; }
    .separator { border-top: 1px dashed #000; margin: 8px 0; }
    table { width: 100%; border-collapse: collapse; }
    table th, table td { font-size: 12px; padding: 2px 0; }
    .totals { margin-top: 10px; }
    .totals table td { padding: 1px 0; }
    .footer { margin-top: 20px; font-size: 10px; }
  </style>
</head>
<body>
  <div class="header text-center">
    <h1>Pastelería Bizcochao</h1>
    <p>RNC: 01800426387<br>Av. Sanvicente de Paul, Santo Domingo, RD<br>Tel: (809) 433-3384</p>
  </div>
  
  <div class="info">
    ${ecfTitle ? `<div style="font-weight:bold;margin-bottom:4px;">${ecfTitle}</div>` : ''}
    ${venta.ecfNumber ? `<div><b>e-NCF:</b> ${venta.ecfNumber}</div>` : ''}
    ${venta.ecfType === '31' && venta.ecfSequenceExpiresAt ? `<div><b>Válida hasta:</b> ${new Date(venta.ecfSequenceExpiresAt).toLocaleDateString('es-DO')}</div>` : ''}
    <div><b>Factura:</b> ${venta.factura}</div>
    <div><b>Fecha:</b> ${
      (() => {
        const d = new Date(venta.updatedAt || venta.fecha);
        return d.toLocaleString('es-DO', { 
          timeZone: 'America/Santo_Domingo', 
          day: '2-digit', 
          month: '2-digit', 
          year: 'numeric', 
          hour: '2-digit', 
          minute: '2-digit',
          hour12: false
        }).replace(',', '');
      })()
    }</div>
    <div><b>Cliente:</b> ${venta.buyerName || venta.cliente?.businessName || venta.cliente?.nombre || venta.clienteNombre || 'Consumidor Final'}</div>
    ${venta.buyerTaxId || venta.cliente?.taxId ? `<div><b>RNC/Cédula:</b> ${venta.buyerTaxId || venta.cliente?.taxId}</div>` : ''}
  </div>
  
  <div class="separator"></div>
  
  <table>
    <thead>
      <tr>
        <th class="text-left">Cant x Prod</th>
        <th class="text-right">Precio</th>
        <th class="text-right">Total</th>
      </tr>
    </thead>
    <tbody>
      ${venta.items.map(item => {
        let displayPrice = Number(item.precio);
        return `
        <tr>
          <td>${item.cantidad} x ${item.nombre}</td>
          <td class="text-right">${formatCurrency(displayPrice)}</td>
          <td class="text-right">${formatCurrency(item.cantidad * displayPrice)}</td>
        </tr>
        `
      }).join('')}
    </tbody>
  </table>
  
  <div class="separator"></div>
  
  <div class="totals">
    <table>
      <tr>
        <td>Subtotal:</td>
        <td class="text-right">${formatCurrency(Number(venta.subtotal))}</td>
      </tr>
      ${Number(venta.descuento) > 0 ? `
      <tr>
        <td>Descuento:</td>
        <td class="text-right">-${formatCurrency(Number(venta.descuento))}</td>
      </tr>` : ''}
      <tr>
        <td>ITBIS (18%):</td>
        <td class="text-right">${formatCurrency(Number(venta.impuesto))}</td>
      </tr>
      <tr class="font-bold">
        <td>Total:</td>
        <td class="text-right">${formatCurrency(Number(venta.total))}</td>
      </tr>
      <tr class="separator-row"><td colspan="2"><div class="separator"></div></td></tr>
      <tr>
        <td>Método Pago:</td>
        <td class="text-right">${venta.metodoPago.toUpperCase()}</td>
      </tr>
      <tr>
        <td>Estado Pago:</td>
        <td class="text-right">${venta.estadoPago.toUpperCase()}</td>
      </tr>
      <tr>
        <td>Monto Recibido:</td>
        <td class="text-right">${formatCurrency(Number(venta.montoPagado))}</td>
      </tr>
      ${Number(venta.balance) > 0 ? `
      <tr class="font-bold">
        <td>Balance Pendiente:</td>
        <td class="text-right">RD$ ${Number(venta.balance).toFixed(2)}</td>
      </tr>` : ''}
    </table>
  </div>
  
  ${hasEcfQr ? `
  <div class="separator"></div>
  <div class="text-center" style="margin: 8px 0;">
    ${qrDataUrl ? `<img src="${qrDataUrl}" alt="QR DGII" style="width: 140px; height: 140px; margin: 0 auto 6px auto;" />` : ''}
    <div style="font-size: 11px;"><b>Código de Seguridad:</b> ${venta.ecfSecurityCode}</div>
    ${venta.ecfSignedAt ? `<div style="font-size: 10px;"><b>Fecha Firma:</b> ${new Date(venta.ecfSignedAt).toLocaleString('es-DO', { timeZone: 'America/Santo_Domingo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).replace(',', '')}</div>` : ''}
  </div>` : ''}
  <div class="footer text-center">
    <p>¡Gracias por su compra!<br>Favor conservar su factura.<br>Dulce o Salado, siempre el mejor sabor.</p>
  </div>
</body>
</html>`;
  }
}

