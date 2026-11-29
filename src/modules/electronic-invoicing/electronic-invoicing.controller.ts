import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthUser } from '../../common/interfaces/auth-user.interface';
import { Public } from '../../decorators/public.decorator';
import {
  ConfigureHistratosWebhookDto,
  EmitSaleEcfDto,
  IssueCreditNoteDto,
  TestHistratosWebhookDto,
} from './dto/electronic-invoicing.dto';
import { ElectronicInvoicingService } from './services/electronic-invoicing.service';

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

@Controller('electronic-invoicing')
export class ElectronicInvoicingController {
  constructor(private readonly service: ElectronicInvoicingService) {}

  private assertAdmin(req?: AuthenticatedRequest): void {
    const role = req?.user?.role;
    if (role !== 'superadmin' && role !== 'admin') {
      throw new ForbiddenException(
        'Solo administradores pueden ejecutar esta acción de facturación electrónica.',
      );
    }
  }

  private getUserId(req?: AuthenticatedRequest): string | undefined {
    return req?.user?.id;
  }

  @Get('config')
  getConfig() {
    return this.service.getConfigStatus();
  }

  @Post('test-connection')
  testConnection(@Req() req: AuthenticatedRequest) {
    this.assertAdmin(req);
    return this.service.testConnection();
  }

  @Post('api-key')
  generateApiKey(@Req() req: AuthenticatedRequest) {
    this.assertAdmin(req);
    return this.service.generateApiKey();
  }

  @Get('company')
  getCompany() {
    return this.service.getCompanyInfo();
  }

  @Get('sequences')
  getSequences(
    @Query('pageIndex') pageIndex?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.service.getSequences(
      pageIndex ? Number(pageIndex) : 1,
      pageSize ? Number(pageSize) : 50,
    );
  }

  @Get('invoices')
  listInvoices(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('ecfType') ecfType?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
  ) {
    return this.service.listInvoices({
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 20,
      ecfType,
      status,
      search,
    });
  }

  @Get('sales/:saleId/invoices')
  findBySaleId(@Param('saleId') saleId: string) {
    return this.service.findBySaleId(saleId);
  }

  @Post('sales/:saleId/emit')
  emitForSale(
    @Param('saleId') saleId: string,
    @Body() dto: EmitSaleEcfDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.emitForSale(saleId, dto, this.getUserId(req));
  }

  @Post('sales/:saleId/credit-note')
  issueCreditNote(
    @Param('saleId') saleId: string,
    @Body() dto: IssueCreditNoteDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.issueCreditNoteForSale(saleId, dto, this.getUserId(req));
  }

  @Post('sales/:saleId/sync-status')
  syncSaleStatus(@Param('saleId') saleId: string) {
    return this.service.syncSaleStatus(saleId);
  }

  @Post('invoices/:id/sync-status')
  syncInvoiceStatus(@Param('id') id: string) {
    return this.service.syncInvoiceStatus(id);
  }

  @Get('invoices/:id/pdf')
  async downloadInvoicePdf(
    @Param('id') id: string,
    @Query('formato') formato: string | undefined,
    @Res() res: Response,
  ) {
    const parsedFormat: 1 | 2 = formato === '2' ? 2 : 1;
    const file = await this.service.downloadInvoicePdf(id, parsedFormat);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
    res.send(file.buffer);
  }

  @Get('sales/:saleId/pdf')
  async downloadSalePdf(
    @Param('saleId') saleId: string,
    @Query('formato') formato: string | undefined,
    @Res() res: Response,
  ) {
    const parsedFormat: 1 | 2 = formato === '2' ? 2 : 1;
    const file = await this.service.downloadSalePdf(saleId, parsedFormat);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${file.filename}"`);
    res.send(file.buffer);
  }

  @Get('invoices/:id/file')
  async downloadInvoiceFile(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @Res() res: Response,
  ) {
    const safeFormat: 'json' | 'xml1' | 'xml2' =
      format === 'json' || format === 'xml2' ? format : 'xml1';
    const file = await this.service.downloadInvoiceFile(id, safeFormat);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    res.send(file.buffer);
  }

  @Get('documents')
  getRemoteDocuments(
    @Query('pageIndex') pageIndex?: string,
    @Query('pageSize') pageSize?: string,
    @Query('tipoDeFuente') tipoDeFuente?: string,
    @Query('ecf') ecf?: string,
    @Query('rncEmisor') rncEmisor?: string,
    @Query('fechaDesde') fechaDesde?: string,
    @Query('fechaHasta') fechaHasta?: string,
  ) {
    const safeFuente: '' | 'E' | 'R' =
      tipoDeFuente === 'E' || tipoDeFuente === 'R' ? tipoDeFuente : '';
    return this.service.getRemoteDocuments({
      pageIndex: pageIndex ? Number(pageIndex) : 1,
      pageSize: pageSize ? Number(pageSize) : 20,
      tipoDeFuente: safeFuente,
      ecf,
      rncEmisor,
      fechaDesde,
      fechaHasta,
    });
  }

  @Get('webhooks')
  getRemoteWebhooks(@Req() req: AuthenticatedRequest) {
    this.assertAdmin(req);
    return this.service.getRemoteWebhooks();
  }

  @Post('webhooks/configure')
  configureWebhook(
    @Body() dto: ConfigureHistratosWebhookDto,
    @Req() req: AuthenticatedRequest,
  ) {
    this.assertAdmin(req);
    return this.service.configureWebhook(dto);
  }

  @Post('webhooks/test')
  testWebhook(
    @Body() dto: TestHistratosWebhookDto,
    @Req() req: AuthenticatedRequest,
  ) {
    this.assertAdmin(req);
    return this.service.testWebhook(dto);
  }

  @Get('webhook-logs')
  getWebhookLogs(
    @Query('limit') limit: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    this.assertAdmin(req);
    return this.service.getWebhookLogs(limit ? Number(limit) : 50);
  }

  @Public()
  @Post('webhook/histratos')
  @HttpCode(HttpStatus.OK)
  receiveHistratosWebhook(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Req() req: Request,
  ) {
    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    return this.service.handleWebhook(headers, body);
  }
}
