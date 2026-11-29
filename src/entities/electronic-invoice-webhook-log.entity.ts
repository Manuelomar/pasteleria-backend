import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('electronic_invoice_webhook_logs')
export class ElectronicInvoiceWebhookLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 200 })
  dedupKey: string;

  @Column({ type: 'varchar', length: 40 })
  eventType: string;

  @Column({ type: 'varchar', length: 30, nullable: true })
  rnc: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  ecfNumber: string | null;

  @Column({ type: 'int', nullable: true })
  histratosDocumentId: number | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  status: string | null;

  @Column({ type: 'boolean', nullable: true })
  sequenceUsed: boolean | null;

  @Column({ type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ default: false })
  processed: boolean;

  @Column({ type: 'text', nullable: true })
  processingError: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
