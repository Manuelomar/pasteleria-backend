import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ElectronicInvoiceWebhookLog } from '../../entities/electronic-invoice-webhook-log.entity';
import { ElectronicInvoice } from '../../entities/electronic-invoice.entity';
import { Venta } from '../../entities/venta.entity';
import { ElectronicInvoicingController } from './electronic-invoicing.controller';
import { ElectronicInvoicingService } from './services/electronic-invoicing.service';
import { HistratosClientService } from './services/histratos-client.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ElectronicInvoice,
      ElectronicInvoiceWebhookLog,
      Venta,
    ]),
  ],
  controllers: [ElectronicInvoicingController],
  providers: [HistratosClientService, ElectronicInvoicingService],
  exports: [HistratosClientService, ElectronicInvoicingService],
})
export class ElectronicInvoicingModule {}
