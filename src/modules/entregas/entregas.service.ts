import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Entrega, EstadoEntrega, EstadoPagoEntrega } from '../../entities/entrega.entity';
import { EntregaItem } from '../../entities/entrega-item.entity';
import { Producto } from '../../entities/producto.entity';
import { Sucursal } from '../../entities/sucursal.entity';
import { User } from '../../entities/user.entity';
import { PaginationDto, PaginatedResponseDto } from '../../common/dto/pagination.dto';
import { AuthUser } from '../../common/interfaces/auth-user.interface';

import { IsString, IsDateString, IsArray, IsNotEmpty, IsOptional, ValidateNested, IsNumber, Min } from 'class-validator';
import { Type } from 'class-transformer';

class EntregaItemDto {
    @IsString()
    @IsNotEmpty()
    productoId: string;

    @IsNumber()
    cantidad: number;
}

export class UpdateEntregaItemDto {
    @IsString()
    @IsOptional()
    id?: string;

    @IsString()
    @IsNotEmpty()
    productoId: string;

    @IsNumber()
    @Min(1)
    cantidad: number;
}

export class UpdateEntregaItemsDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => UpdateEntregaItemDto)
    items: UpdateEntregaItemDto[];

    @IsString()
    @IsOptional()
    proveedorId?: string;
}

export class CreateEntregaDto {
    @IsString()
    @IsOptional()
    proveedorId: string;

    @IsString()
    @IsOptional()
    sucursalId?: string;

    @IsDateString()
    @IsNotEmpty()
    fechaPrevista: Date;

    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => EntregaItemDto)
    items: EntregaItemDto[];
}

export class IngresoRapidoDto {
    @IsString()
    @IsNotEmpty()
    proveedorId: string;

    @IsString()
    @IsNotEmpty()
    sucursalId: string;

    @IsString()
    @IsNotEmpty()
    productoId: string;

    @IsNumber()
    @Min(1)
    cantidad: number;

    @IsNumber()
    @IsOptional()
    precioCosto?: number;

    @IsString()
    @IsOptional()
    estadoPago?: EstadoPagoEntrega;
}

@Injectable()
export class EntregasService {
    constructor(
        @InjectRepository(Entrega)
        private entregaRepository: Repository<Entrega>,
        @InjectRepository(EntregaItem)
        private entregaItemRepository: Repository<EntregaItem>,
        @InjectRepository(Producto)
        private productoRepository: Repository<Producto>,
        @InjectRepository(Sucursal)
        private sucursalRepository: Repository<Sucursal>,
        @InjectRepository(User)
        private userRepository: Repository<User>,
    ) {}

    async ingresoRapido(dto: IngresoRapidoDto, user?: AuthUser) {
        if (!user || (user.role !== 'admin' && user.role !== 'superadmin')) {
            throw new BadRequestException('Solo administradores pueden realizar ingreso rápido de stock');
        }

        const sucursal = await this.sucursalRepository.findOne({ where: { id: dto.sucursalId } });
        if (!sucursal) {
            throw new NotFoundException('Sucursal no encontrada');
        }

        const proveedor = await this.userRepository.findOne({ where: { id: dto.proveedorId } });
        if (!proveedor) {
            throw new NotFoundException('Proveedor no encontrado');
        }

        // Producto de referencia
        const refProd = await this.productoRepository.findOne({ where: { id: dto.productoId } });
        if (!refProd) {
            throw new NotFoundException('Producto no encontrado');
        }

        const trimmedName = refProd.nombre.trim();

        // 1. Si refProd ya es el producto interno de la sucursal de destino, usarlo directamente
        let internalProd: Producto | null = null;
        if (!refProd.proveedorId && refProd.sucursalId === dto.sucursalId) {
            internalProd = refProd;
        }

        // 2. Buscar por nombre normalizado (TRIM + LOWER) en la sucursal
        const matchingInternalProds = await this.productoRepository.createQueryBuilder('p')
            .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: trimmedName })
            .andWhere('p.proveedorId IS NULL')
            .andWhere('p.sucursalId = :sucursalId', { sucursalId: dto.sucursalId })
            .orderBy('p.createdAt', 'ASC')
            .getMany();

        if (matchingInternalProds.length > 0) {
            if (!internalProd) {
                internalProd = matchingInternalProds[0];
            }
            // Consolidar duplicados si existieran
            const duplicates = matchingInternalProds.filter(p => p.id !== internalProd!.id);
            for (const dup of duplicates) {
                internalProd.cantidad = (internalProd.cantidad || 0) + (dup.cantidad || 0);
                await this.entregaItemRepository.manager.query(
                    `UPDATE venta_items SET "productoId" = $1 WHERE "productoId" = $2`,
                    [internalProd.id, dup.id]
                );
                await this.entregaItemRepository.manager.query(
                    `UPDATE entrega_items SET "productoId" = $1 WHERE "productoId" = $2`,
                    [internalProd.id, dup.id]
                );
                await this.productoRepository.delete(dup.id);
            }
        }

        // Buscar producto del proveedor si existe en su catálogo con coincidencia flexible
        const prodProv = await this.productoRepository.createQueryBuilder('p')
            .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: trimmedName })
            .andWhere('p.proveedorId = :provId', { provId: dto.proveedorId })
            .getOne();

        // Determinar costo unitario
        let costoUnitario = Number(dto.precioCosto);
        if (isNaN(costoUnitario) || costoUnitario <= 0) {
            costoUnitario = prodProv ? Number(prodProv.precioCosto) : Number(refProd.precioCosto || 0);
        }

        // Actualizar o crear producto interno en la sucursal
        if (internalProd) {
            internalProd.nombre = trimmedName;
            internalProd.cantidad = (internalProd.cantidad || 0) + dto.cantidad;
            if (internalProd.contable !== false) {
                internalProd.disponible = internalProd.cantidad > 0;
            }
            if (costoUnitario > 0 && Number(internalProd.precioCosto) !== costoUnitario) {
                if (!internalProd.historialCostos) {
                    internalProd.historialCostos = [];
                }
                internalProd.historialCostos.push(Number(internalProd.precioCosto));
                internalProd.precioCosto = costoUnitario;
            }
            await this.productoRepository.save(internalProd);
        } else {
            internalProd = this.productoRepository.create({
                nombre: trimmedName,
                categoria: refProd.categoria,
                tipo: refProd.tipo,
                precioCosto: costoUnitario,
                precio: prodProv?.precio || refProd.precio || 0,
                precioUber: refProd.precioUber || 0,
                precioPedidosYa: refProd.precioPedidosYa || 0,
                descripcion: refProd.descripcion,
                imagen: refProd.imagen,
                disponible: true,
                cantidad: dto.cantidad,
                contable: refProd.contable ?? true,
                proveedorId: null,
                sucursalId: dto.sucursalId,
            });
            await this.productoRepository.save(internalProd);
        }

        // Si el proveedor maneja stock de este producto, deducir
        if (prodProv) {
            if (prodProv.contable !== false) {
                prodProv.cantidad = Math.max(0, (prodProv.cantidad || 0) - dto.cantidad);
                prodProv.disponible = prodProv.cantidad > 0;
            } else {
                prodProv.cantidad = Math.max(0, (prodProv.cantidad || 0) - dto.cantidad);
            }
            await this.productoRepository.save(prodProv);
        }

        // Crear la Entrega
        const totalCosto = costoUnitario * dto.cantidad;
        const fechaHoy = new Date();
        const estadoPago: EstadoPagoEntrega = dto.estadoPago || 'pendiente_pago';

        const entrega = this.entregaRepository.create({
            proveedorId: dto.proveedorId,
            sucursalId: dto.sucursalId,
            fechaPrevista: fechaHoy,
            fechaReal: fechaHoy,
            totalCosto,
            estadoEntrega: 'entregada',
            estadoPago,
            agregadoAlStock: true,
        });
        const savedEntrega = await this.entregaRepository.save(entrega);

        // Crear el EntregaItem
        const entregaItem = this.entregaItemRepository.create({
            entregaId: savedEntrega.id,
            productoId: prodProv?.id || internalProd.id,
            nombre: internalProd.nombre,
            cantidad: dto.cantidad,
            precioCosto: costoUnitario,
        });
        await this.entregaItemRepository.save(entregaItem);

        return {
            entrega: savedEntrega,
            producto: internalProd,
        };
    }

    async create(createEntregaDto: CreateEntregaDto, user?: AuthUser) {
        const { proveedorId, fechaPrevista, items, sucursalId } = createEntregaDto;
        let targetSucursalId = sucursalId || user?.sucursalId || null;

        if (!targetSucursalId) {
            const defaultSucursal = await this.sucursalRepository.findOne({ where: { codigo: 'AR' } })
                || await this.sucursalRepository.findOne({ where: { activa: true } });
            if (defaultSucursal) {
                targetSucursalId = defaultSucursal.id;
            }
        }
        
        let totalCosto = 0;
        const entregaItems = [];

        for (const item of items) {
            const producto = await this.productoRepository.findOne({ where: { id: item.productoId }});
            if (!producto) {
                throw new NotFoundException(`Producto ${item.productoId} no encontrado`);
            }
            if (producto.proveedorId !== proveedorId && user?.role !== 'admin' && user?.role !== 'superadmin') {
                throw new BadRequestException(`Producto ${producto.nombre} no pertenece al proveedor ${proveedorId}`);
            }

            const itemCosto = producto.precioCosto * item.cantidad;
            totalCosto += itemCosto;

            entregaItems.push({
                productoId: producto.id,
                nombre: producto.nombre,
                cantidad: item.cantidad,
                precioCosto: producto.precioCosto,
            });
        }

        const entrega = this.entregaRepository.create({
            proveedorId,
            sucursalId: targetSucursalId,
            fechaPrevista,
            totalCosto,
            items: entregaItems,
            estadoEntrega: 'en_espera',
            estadoPago: 'pendiente_pago'
        });

        return this.entregaRepository.save(entrega);
    }

    async findAll(user?: AuthUser, filtro?: string, sucursalId?: string, proveedorId?: string) {
        const query = this.entregaRepository.createQueryBuilder('entrega')
            .leftJoinAndSelect('entrega.proveedor', 'proveedor')
            .leftJoinAndSelect('entrega.sucursal', 'sucursal')
            .leftJoinAndSelect('entrega.items', 'items')
            .leftJoinAndSelect('items.producto', 'producto');
        
        if (user && user.role !== 'superadmin') {
            if (user.isProvider && user.sucursalId) {
                query.andWhere(
                    '(entrega.sucursalId = :userSucursalId OR entrega.proveedorId = :userId)',
                    { userSucursalId: user.sucursalId, userId: user.id }
                );
            } else if (user.sucursalId) {
                query.andWhere('entrega.sucursalId = :userSucursalId', { userSucursalId: user.sucursalId });
            } else if (user.role === 'proveedor') {
                query.andWhere('entrega.proveedorId = :userId', { userId: user.id });
            }
        } else if (sucursalId && sucursalId !== 'todas') {
            query.andWhere('entrega.sucursalId = :sucursalId', { sucursalId });
        }

        if (proveedorId && proveedorId !== 'todos' && proveedorId !== 'todas') {
            const pIds = proveedorId.split(',').map(id => id.trim()).filter(Boolean);
            if (pIds.length === 1) {
                query.andWhere('entrega.proveedorId = :provId', { provId: pIds[0] });
            } else if (pIds.length > 1) {
                query.andWhere('entrega.proveedorId IN (:...provIds)', { provIds: pIds });
            }
        }
        
        if (filtro && filtro !== 'todos') {
            if (filtro === 'pendiente') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'en_espera', estadoP: 'pendiente_pago' });
            } else if (filtro === 'pagado_no_entregado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'en_espera', estadoP: 'pagado' });
            } else if (filtro === 'entregado_no_pagado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'entregada', estadoP: 'pendiente_pago' });
            } else if (filtro === 'finalizado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'entregada', estadoP: 'pagado' });
            }
        }

        query.orderBy('entrega.createdAt', 'DESC');
        
        return query.getMany();
    }

    async findAllPaged(
        paginationDto: PaginationDto,
        user?: AuthUser,
        filtro?: string,
        search?: string,
        proveedorId?: string,
        sucursalId?: string,
    ): Promise<PaginatedResponseDto<Entrega>> {
        const { pageNumber = 1, pageSize = 10 } = paginationDto;
        const skip = (pageNumber - 1) * pageSize;

        const query = this.entregaRepository.createQueryBuilder('entrega')
            .leftJoinAndSelect('entrega.proveedor', 'proveedor')
            .leftJoinAndSelect('entrega.sucursal', 'sucursal')
            .leftJoinAndSelect('entrega.items', 'items')
            .leftJoinAndSelect('items.producto', 'producto');
        
        if (user && user.role !== 'superadmin') {
            if (user.isProvider && user.sucursalId) {
                query.andWhere(
                    '(entrega.sucursalId = :userSucursalId OR entrega.proveedorId = :userId)',
                    { userSucursalId: user.sucursalId, userId: user.id }
                );
            } else if (user.sucursalId) {
                query.andWhere('entrega.sucursalId = :userSucursalId', { userSucursalId: user.sucursalId });
            } else if (user.role === 'proveedor') {
                query.andWhere('entrega.proveedorId = :userId', { userId: user.id });
            }
        } else if (sucursalId && sucursalId !== 'todas') {
            query.andWhere('entrega.sucursalId = :sucursalId', { sucursalId });
        }

        if (proveedorId && proveedorId !== 'todos' && proveedorId !== 'todas') {
            const pIds = proveedorId.split(',').map(id => id.trim()).filter(Boolean);
            if (pIds.length === 1) {
                query.andWhere('entrega.proveedorId = :provId', { provId: pIds[0] });
            } else if (pIds.length > 1) {
                query.andWhere('entrega.proveedorId IN (:...provIds)', { provIds: pIds });
            }
        }
        
        if (filtro && filtro !== 'todos') {
            if (filtro === 'pendiente') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'en_espera', estadoP: 'pendiente_pago' });
            } else if (filtro === 'pagado_no_entregado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'en_espera', estadoP: 'pagado' });
            } else if (filtro === 'entregado_no_pagado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'entregada', estadoP: 'pendiente_pago' });
            } else if (filtro === 'finalizado') {
                query.andWhere('entrega.estadoEntrega = :estadoE AND entrega.estadoPago = :estadoP', { estadoE: 'entregada', estadoP: 'pagado' });
            }
        }

        if (search) {
            query.andWhere('proveedor.nombre ILIKE :search', { search: `%${search}%` });
        }
        
        query.orderBy('entrega.createdAt', 'DESC');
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

    async updateEstadoEntrega(id: string, estado: EstadoEntrega) {
        const entrega = await this.entregaRepository.findOne({ where: { id }});
        if (!entrega) throw new NotFoundException('Entrega no encontrada');
        
        entrega.estadoEntrega = estado;
        if (estado === 'entregada') {
            entrega.fechaReal = new Date();
        } else {
            entrega.fechaReal = null;
        }
        return this.entregaRepository.save(entrega);
    }

    async updateEstadoPago(id: string, estado: EstadoPagoEntrega) {
        const entrega = await this.entregaRepository.findOne({ where: { id }});
        if (!entrega) throw new NotFoundException('Entrega no encontrada');
        
        entrega.estadoPago = estado;
        return this.entregaRepository.save(entrega);
    }

    async addToStock(id: string) {
        const entrega = await this.entregaRepository.findOne({
            where: { id },
            relations: ['items', 'items.producto']
        });
        
        if (!entrega) throw new NotFoundException('Entrega no encontrada');
        if (entrega.estadoEntrega !== 'entregada') {
            throw new BadRequestException('La entrega debe estar en estado Entregada para añadir al stock');
        }
        if (entrega.agregadoAlStock) {
            throw new BadRequestException('Esta entrega ya fue agregada al stock');
        }

        for (const item of entrega.items) {
            let prodProv = item.producto;
            if (!prodProv && item.nombre) {
                prodProv = await this.productoRepository.createQueryBuilder('p')
                    .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: item.nombre.trim() })
                    .andWhere('p.proveedorId = :provId', { provId: entrega.proveedorId })
                    .getOne();
                if (prodProv) {
                    item.producto = prodProv;
                    item.productoId = prodProv.id;
                }
            }
            if (!prodProv) continue;

            // Find internal product by normalized name and branch
            const targetSucursalId = entrega.sucursalId;
            const trimmedName = prodProv.nombre.trim();

            const matchingInternalProds = await this.productoRepository.createQueryBuilder('p')
                .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: trimmedName })
                .andWhere('p.proveedorId IS NULL')
                .andWhere(targetSucursalId ? 'p.sucursalId = :sucursalId' : 'p.sucursalId IS NULL', { sucursalId: targetSucursalId })
                .orderBy('p.createdAt', 'ASC')
                .getMany();

            let internalProd: Producto | null = null;
            if (matchingInternalProds.length > 0) {
                internalProd = matchingInternalProds[0];
                const duplicates = matchingInternalProds.filter(p => p.id !== internalProd!.id);
                for (const dup of duplicates) {
                    internalProd.cantidad = (internalProd.cantidad || 0) + (dup.cantidad || 0);
                    await this.entregaItemRepository.manager.query(
                        `UPDATE venta_items SET "productoId" = $1 WHERE "productoId" = $2`,
                        [internalProd.id, dup.id]
                    );
                    await this.entregaItemRepository.manager.query(
                        `UPDATE entrega_items SET "productoId" = $1 WHERE "productoId" = $2`,
                        [internalProd.id, dup.id]
                    );
                    await this.productoRepository.delete(dup.id);
                }
            }

            if (internalProd) {
                internalProd.nombre = trimmedName;
                internalProd.cantidad = (internalProd.cantidad || 0) + item.cantidad;
                
                if (internalProd.contable !== false) {
                    internalProd.disponible = internalProd.cantidad > 0;
                }
                
                // Actualizar historial de costos si el costo cambió
                if (Number(internalProd.precioCosto) !== Number(prodProv.precioCosto)) {
                    if (!internalProd.historialCostos) {
                        internalProd.historialCostos = [];
                    }
                    internalProd.historialCostos.push(Number(internalProd.precioCosto));
                    internalProd.precioCosto = prodProv.precioCosto;
                }

                await this.productoRepository.save(internalProd);
            } else {
                internalProd = this.productoRepository.create({
                    nombre: trimmedName,
                    categoria: prodProv.categoria,
                    tipo: prodProv.tipo,
                    precioCosto: prodProv.precioCosto,
                    precio: prodProv.precio,
                    precioUber: prodProv.precioUber || 0,
                    precioPedidosYa: prodProv.precioPedidosYa || 0,
                    descripcion: prodProv.descripcion,
                    imagen: prodProv.imagen,
                    disponible: true,
                    cantidad: item.cantidad,
                    proveedorId: null,
                    sucursalId: targetSucursalId || null,
                });
                await this.productoRepository.save(internalProd);
            }

            // Deduct from provider only when the product belongs to that provider
            if (prodProv.proveedorId === entrega.proveedorId) {
                await this.adjustProductStock(prodProv, -item.cantidad);
            }
        }

        entrega.agregadoAlStock = true;
        return this.entregaRepository.save(entrega);
    }

    private async findInternalProductByName(nombre: string, sucursalId: string | null): Promise<Producto | null> {
        const qb = this.productoRepository.createQueryBuilder('p')
            .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: nombre.trim() })
            .andWhere('p.proveedorId IS NULL');
        if (sucursalId) {
            qb.andWhere('p.sucursalId = :sucursalId', { sucursalId });
        } else {
            qb.andWhere('p.sucursalId IS NULL');
        }
        return qb.orderBy('p.createdAt', 'ASC').getOne();
    }

    private async findProviderProductByName(nombre: string, proveedorId: string): Promise<Producto | null> {
        return this.productoRepository.createQueryBuilder('p')
            .where('TRIM(LOWER(p.nombre)) = TRIM(LOWER(:nombre))', { nombre: nombre.trim() })
            .andWhere('p.proveedorId = :provId', { provId: proveedorId })
            .getOne();
    }

    private async adjustProductStock(producto: Producto, delta: number): Promise<void> {
        producto.cantidad = Math.max(0, (producto.cantidad || 0) + delta);
        if (producto.contable !== false) {
            producto.disponible = producto.cantidad > 0;
        } else if (producto.cantidad > 0) {
            producto.disponible = true;
        }
        await this.productoRepository.save(producto);
    }

    async updateItems(id: string, updateItemsDto: UpdateEntregaItemsDto) {
        const entrega = await this.entregaRepository.findOne({
            where: { id },
            relations: ['items', 'items.producto', 'proveedor']
        });
        if (!entrega) {
            throw new NotFoundException('Entrega no encontrada');
        }
        if (entrega.estadoPago === 'pagado') {
            throw new BadRequestException('No se pueden modificar los artículos ni el proveedor de una entrega que ya fue pagada.');
        }
        if (!updateItemsDto.items || updateItemsDto.items.length === 0) {
            throw new BadRequestException('La entrega debe contener al menos un producto. Si deseas eliminarla por completo, utiliza la opción borrar entrega.');
        }

        // Validar cantidades positivas
        for (const item of updateItemsDto.items) {
            if (!item.cantidad || item.cantidad <= 0) {
                throw new BadRequestException('La cantidad de cada producto debe ser mayor a 0');
            }
        }

        const oldProveedorId = entrega.proveedorId;
        const requestedProveedorId = updateItemsDto.proveedorId?.trim();
        const newProveedorId = requestedProveedorId || oldProveedorId;
        const providerChanged = newProveedorId !== oldProveedorId;

        let newProveedor = entrega.proveedor;
        if (providerChanged) {
            const foundProveedor = await this.userRepository.findOne({ where: { id: newProveedorId } });
            if (!foundProveedor || foundProveedor.eliminado || foundProveedor.activo === false) {
                throw new NotFoundException('Proveedor no encontrado o inactivo');
            }
            if (foundProveedor.role !== 'proveedor' && !foundProveedor.isProvider) {
                throw new BadRequestException('El usuario seleccionado no es un proveedor válido');
            }
            newProveedor = foundProveedor;
        }

        // Si ya fue agregada al stock, ajustamos diferencias en inventario interno y de proveedores
        if (entrega.agregadoAlStock) {
            for (const oldItem of entrega.items) {
                const matchedNewItem = updateItemsDto.items.find(
                    newItem => (oldItem.productoId && newItem.productoId === oldItem.productoId) || (oldItem.id && newItem.id === oldItem.id)
                );
                const newCantidad = matchedNewItem ? Number(matchedNewItem.cantidad) : 0;
                const oldCantidad = Number(oldItem.cantidad);
                const diff = newCantidad - oldCantidad; // Negativo si se redujo o eliminó
                const productName = oldItem.nombre?.trim() || oldItem.producto?.nombre?.trim();

                if (diff !== 0 && productName) {
                    // 1. Ajustar producto interno en la sucursal de la entrega
                    const internalProd = await this.findInternalProductByName(productName, entrega.sucursalId ?? null);
                    if (internalProd) {
                        await this.adjustProductStock(internalProd, diff);
                    }
                }

                // 2. Ajustar producto del proveedor anterior
                let prodProvOld: Producto | null =
                    oldItem.producto && oldItem.producto.proveedorId === oldProveedorId
                        ? oldItem.producto
                        : null;
                if (!prodProvOld && productName) {
                    prodProvOld = await this.findProviderProductByName(productName, oldProveedorId);
                }

                if (prodProvOld) {
                    if (providerChanged) {
                        // El proveedor anterior no realizó esta entrega: devolver toda su cantidad previa
                        await this.adjustProductStock(prodProvOld, oldCantidad);
                    } else if (diff !== 0) {
                        await this.adjustProductStock(prodProvOld, -diff);
                    }
                }
            }

            // Si cambió el proveedor, descontar las cantidades resultantes al nuevo proveedor
            if (providerChanged) {
                for (const newItemDto of updateItemsDto.items) {
                    const matchedOldItem = entrega.items.find(
                        oldItem => (oldItem.productoId && newItemDto.productoId === oldItem.productoId) || (oldItem.id && newItemDto.id === oldItem.id)
                    );
                    let productName = matchedOldItem?.nombre?.trim() || matchedOldItem?.producto?.nombre?.trim();
                    if (!productName && newItemDto.productoId) {
                        const refProd = await this.productoRepository.findOne({ where: { id: newItemDto.productoId } });
                        productName = refProd?.nombre?.trim();
                    }
                    if (productName) {
                        const prodProvNew = await this.findProviderProductByName(productName, newProveedorId);
                        if (prodProvNew) {
                            await this.adjustProductStock(prodProvNew, -Number(newItemDto.cantidad));
                        }
                    }
                }
            }
        }

        // Procesar nuevos items y calcular nuevo totalCosto
        let totalCosto = 0;
        const newItems: EntregaItem[] = [];

        const oldItemsByProdId = new Map<string, EntregaItem>();
        const oldItemsById = new Map<string, EntregaItem>();
        for (const item of entrega.items) {
            if (item.productoId) {
                oldItemsByProdId.set(item.productoId, item);
            }
            if (item.id) {
                oldItemsById.set(item.id, item);
            }
        }

        for (const itemDto of updateItemsDto.items) {
            const existingItem = (itemDto.id ? oldItemsById.get(itemDto.id) : undefined) || oldItemsByProdId.get(itemDto.productoId);
            const producto = itemDto.productoId
                ? await this.productoRepository.findOne({ where: { id: itemDto.productoId } })
                : null;
            if (!producto && !existingItem) {
                throw new NotFoundException(`Producto ${itemDto.productoId} no encontrado`);
            }

            const itemName = producto?.nombre || existingItem?.nombre || 'Producto';
            const precioCosto = existingItem
                ? Number(existingItem.precioCosto ?? producto?.precioCosto ?? 0)
                : Number(producto?.precioCosto || 0);
            const cantidad = Number(itemDto.cantidad);
            totalCosto += precioCosto * cantidad;

            let targetProductoId: string | null = producto?.id ?? existingItem?.productoId ?? null;
            if (providerChanged && itemName) {
                const prodProvNew = await this.findProviderProductByName(itemName, newProveedorId);
                if (prodProvNew) {
                    targetProductoId = prodProvNew.id;
                }
            }

            if (existingItem) {
                existingItem.cantidad = cantidad;
                existingItem.precioCosto = precioCosto;
                existingItem.nombre = itemName;
                if (targetProductoId) {
                    existingItem.productoId = targetProductoId;
                }
                newItems.push(existingItem);
            } else if (targetProductoId) {
                const newItem = this.entregaItemRepository.create({
                    entregaId: entrega.id,
                    productoId: targetProductoId,
                    nombre: itemName,
                    cantidad,
                    precioCosto
                });
                newItems.push(newItem);
            }
        }

        // Eliminar de BD los items que fueron quitados de la entrega
        const keptIds = new Set(newItems.map(i => i.id).filter(Boolean));
        const keptProdIds = new Set(newItems.map(i => i.productoId).filter(Boolean));
        const itemsToRemove = entrega.items.filter(
            item => !(item.id && keptIds.has(item.id)) && !(item.productoId && keptProdIds.has(item.productoId))
        );
        if (itemsToRemove.length > 0) {
            await this.entregaItemRepository.remove(itemsToRemove);
        }

        // Guardar items y entrega con proveedor y total actualizados
        await this.entregaItemRepository.save(newItems);
        entrega.proveedorId = newProveedorId;
        entrega.proveedor = newProveedor;
        entrega.totalCosto = totalCosto;
        entrega.items = newItems;
        await this.entregaRepository.save(entrega);

        return this.entregaRepository.findOne({
            where: { id: entrega.id },
            relations: ['proveedor', 'sucursal', 'items', 'items.producto']
        });
    }

    async remove(id: string, user?: AuthUser) {
        const entrega = await this.entregaRepository.findOne({
            where: { id },
            relations: ['items', 'items.producto']
        });
        if (!entrega) throw new NotFoundException('Entrega no encontrada');

        const isAdmin = !user || user.role === 'admin' || user.role === 'superadmin';
        if (!isAdmin) {
            if (entrega.proveedorId !== user.id) {
                throw new ForbiddenException('No tienes permiso para eliminar esta entrega');
            }
            if (entrega.agregadoAlStock) {
                throw new BadRequestException('Solo un administrador puede eliminar una entrega que ya fue agregada al stock');
            }
            if (entrega.estadoPago === 'pagado') {
                throw new BadRequestException('Solo un administrador puede eliminar una entrega que ya fue pagada');
            }
        }

        // Si ya fue añadida al inventario, revertimos el stock en tienda y en catálogo del proveedor
        if (entrega.agregadoAlStock) {
            for (const item of entrega.items) {
                const productName = item.nombre?.trim() || item.producto?.nombre?.trim();
                const qty = Number(item.cantidad || 0);
                if (!productName || qty <= 0) continue;

                const internalProd = await this.findInternalProductByName(productName, entrega.sucursalId ?? null);
                if (internalProd) {
                    await this.adjustProductStock(internalProd, -qty);
                }

                let prodProv: Producto | null =
                    item.producto && item.producto.proveedorId === entrega.proveedorId
                        ? item.producto
                        : null;
                if (!prodProv) {
                    prodProv = await this.findProviderProductByName(productName, entrega.proveedorId);
                }
                if (prodProv) {
                    await this.adjustProductStock(prodProv, qty);
                }
            }
        }

        if (entrega.items && entrega.items.length > 0) {
            await this.entregaItemRepository.remove(entrega.items);
        }
        await this.entregaRepository.delete(entrega.id);
        return { message: 'Entrega eliminada correctamente' };
    }
}
