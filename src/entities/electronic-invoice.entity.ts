import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

export type ElectronicInvoiceStatus =
  | 'RESERVED'
  | 'PENDING'
  | 'ACCEPTED'
  | 'CONDITIONAL_ACCEPTED'
  | 'REJECTED'
  | 'FAILED'
  | 'ERROR'
  | 'SIGN_FAILED';

@Entity('electronic_invoices')
export class ElectronicInvoice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  saleId: string | null;

  @Column({ type: 'uuid', nullable: true })
  relatedInvoiceId: string | null;

  @Column({ type: 'varchar', length: 20, default: 'dev' })
  environment: string;

  @Column({ type: 'int', nullable: true })
  companyId: number | null;

  @Column({ type: 'varchar', length: 20 })
  issuerRnc: string;

  @Column({ type: 'varchar', length: 10 })
  ecfType: string;

  @Index()
  @Column({ type: 'varchar', length: 20 })
  ecfNumber: string;

  @Column({ type: 'timestamp', nullable: true })
  sequenceExpiresAt: Date | null;

  @Column({ type: 'varchar', length: 30, nullable: true })
  buyerTaxId: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  buyerName: string | null;

  @Column({ type: 'varchar', length: 5, default: 'DOP' })
  currency: string;

  @Column('decimal', { precision: 12, scale: 2, default: 0 })
  subtotalAmount: number;

  @Column('decimal', { precision: 12, scale: 2, default: 0 })
  discountAmount: number;

  @Column('decimal', { precision: 12, scale: 2, default: 0 })
  taxAmount: number;

  @Column('decimal', { precision: 12, scale: 2, default: 0 })
  totalAmount: number;

  @Column({ type: 'varchar', length: 40, default: 'RESERVED' })
  status: ElectronicInvoiceStatus;

  @Column({ type: 'int', nullable: true })
  dgiiStatusCode: number | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  dgiiStatusName: string | null;

  @Column({ type: 'text', nullable: true })
  statusMessage: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  securityCode: string | null;

  @Column({ type: 'timestamp', nullable: true })
  signedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  qrUrl: string | null;

  @Column({ type: 'text', nullable: true, select: false })
  xmlContent: string | null;

  @Column({ type: 'jsonb', nullable: true, select: false })
  requestPayload: Record<string, unknown> | null;

  @Column({ type: 'jsonb', nullable: true, select: false })
  responsePayload: Record<string, unknown> | null;

  @Index()
  @Column({ type: 'int', nullable: true })
  histratosDocumentId: number | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  trackingNumber: string | null;

  @Column({ type: 'boolean', nullable: true })
  sequenceUsed: boolean | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  modifiedEcfNumber: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  modifiedEcfDate: string | null;

  @Column({ type: 'int', nullable: true })
  modificationReasonId: number | null;

  @Column({ type: 'text', nullable: true })
  modificationReasonDesc: string | null;

  @Column({ type: 'int', nullable: true })
  creditNoteIndicator: number | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  createdByUserId: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
