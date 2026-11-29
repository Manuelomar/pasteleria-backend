import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn, OneToMany, ManyToOne, JoinColumn } from 'typeorm';
import { VentaItem } from './venta-item.entity';
import { Cliente } from './cliente.entity';
import { Sucursal } from './sucursal.entity';

export type MetodoPago = "efectivo" | "tarjeta" | "transferencia" | "uberEats" | "pedidosYa";
export type EstadoPago = "pagado" | "pendiente" | "parcial";

@Entity('ventas')
export class Venta {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column()
    factura: string;

    @Column({ nullable: true })
    clienteId: string;

    @ManyToOne(() => Cliente, { nullable: true, onDelete: 'SET NULL' })
    @JoinColumn({ name: 'clienteId' })
    cliente: Cliente;

    @Column({ nullable: true })
    clienteNombre: string;

    @OneToMany(() => VentaItem, item => item.venta, { cascade: true, eager: true })
    items: VentaItem[];

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    subtotal: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    descuento: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    impuesto: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    total: number;

    @Column({ type: 'enum', enum: ['efectivo', 'tarjeta', 'transferencia', 'uberEats', 'pedidosYa'], default: 'efectivo' })
    metodoPago: MetodoPago;

    @Column({ type: 'enum', enum: ['pagado', 'pendiente', 'parcial'], default: 'pagado' })
    estadoPago: EstadoPago;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    montoPagado: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    balance: number;

    @Column({ nullable: true })
    cajeroId: string;

    @Column({ nullable: true })
    sucursalId: string | null;

    @ManyToOne(() => Sucursal, { nullable: true, onDelete: 'SET NULL' })
    @JoinColumn({ name: 'sucursalId' })
    sucursal: Sucursal | null;

    @Column({ default: false })
    isElectronicInvoice: boolean;

    @Column({ type: 'varchar', length: 10, nullable: true })
    ecfType: string | null;

    @Column({ type: 'varchar', length: 20, nullable: true })
    ecfNumber: string | null;

    @Column({ type: 'timestamp', nullable: true })
    ecfSequenceExpiresAt: Date | null;

    @Column({ type: 'varchar', length: 40, nullable: true })
    ecfStatus: string | null;

    @Column({ type: 'varchar', length: 60, nullable: true })
    ecfStatusName: string | null;

    @Column({ type: 'text', nullable: true })
    ecfStatusMessage: string | null;

    @Column({ type: 'varchar', length: 20, nullable: true })
    ecfSecurityCode: string | null;

    @Column({ type: 'timestamp', nullable: true })
    ecfSignedAt: Date | null;

    @Column({ type: 'text', nullable: true })
    ecfQrUrl: string | null;

    @Column({ type: 'text', nullable: true, select: false })
    ecfXml: string | null;

    @Column({ type: 'int', nullable: true })
    histratosDocumentId: number | null;

    @Column({ type: 'varchar', length: 120, nullable: true })
    ecfTrackingNumber: string | null;

    @Column({ type: 'boolean', nullable: true })
    ecfSequenceUsed: boolean | null;

    @Column({ type: 'varchar', length: 30, nullable: true })
    buyerTaxId: string | null;

    @Column({ type: 'varchar', length: 200, nullable: true })
    buyerName: string | null;

    @Column({ type: 'varchar', length: 20, nullable: true })
    modifiedEcfNumber: string | null;

    @Column({ type: 'uuid', nullable: true })
    modifiedSaleId: string | null;

    @Column({ type: 'int', nullable: true })
    modificationReasonId: number | null;

    @Column({ type: 'text', nullable: true })
    modificationReasonDesc: string | null;

    @Column({ type: 'timestamp' })
    fecha: Date;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
