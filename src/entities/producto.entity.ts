import { Entity, Column, PrimaryGeneratedColumn, CreateDateColumn, UpdateDateColumn, ManyToOne, JoinColumn } from 'typeorm';
import { Sucursal } from './sucursal.entity';

export type TipoProducto = 'dulce' | 'salado' | 'bebida' | 'material' | 'combo';

@Entity('productos')
export class Producto {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column()
    nombre: string;

    @Column()
    categoria: string;

    @Column({ type: 'enum', enum: ['dulce', 'salado', 'bebida', 'material', 'combo'], default: 'dulce' })
    tipo: TipoProducto;

    @Column({ nullable: true })
    proveedorId: string;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    precioCosto: number;

    @Column('decimal', { precision: 10, scale: 2 })
    precio: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    precioUber: number;

    @Column('decimal', { precision: 10, scale: 2, default: 0 })
    precioPedidosYa: number;

    @Column({ default: true })
    disponible: boolean;

    @Column({ default: true })
    contable: boolean;

    @Column('text', { nullable: true })
    imagen: string;

    @Column('text', { nullable: true })
    descripcion: string;

    @Column({ default: 0 })
    vendidos: number;

    @Column({ type: 'int', default: 0 })
    cantidad: number;

    @Column({ type: 'jsonb', nullable: true, default: [] })
    historialCostos: number[];

    @Column({ nullable: true })
    sucursalId: string | null;

    @ManyToOne(() => Sucursal, { nullable: true, onDelete: 'SET NULL' })
    @JoinColumn({ name: 'sucursalId' })
    sucursal: Sucursal | null;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
