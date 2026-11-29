import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException } from '@nestjs/common';
import { EntregasService } from './entregas.service';
import { Entrega } from '../../entities/entrega.entity';
import { EntregaItem } from '../../entities/entrega-item.entity';
import { Producto } from '../../entities/producto.entity';
import { Sucursal } from '../../entities/sucursal.entity';
import { User } from '../../entities/user.entity';

describe('EntregasService', () => {
  let service: EntregasService;

  const mockEntregaRepository = {
    find: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const mockEntregaItemRepository = {
    create: jest.fn(),
    save: jest.fn(),
    remove: jest.fn(),
  };

  const mockProductoRepository = {
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    createQueryBuilder: jest.fn(),
  };

  const mockSucursalRepository = {
    findOne: jest.fn(),
  };

  const mockUserRepository = {
    findOne: jest.fn(),
  };

  const createQbMock = (result: unknown) => ({
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(result),
  });

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EntregasService,
        {
          provide: getRepositoryToken(Entrega),
          useValue: mockEntregaRepository,
        },
        {
          provide: getRepositoryToken(EntregaItem),
          useValue: mockEntregaItemRepository,
        },
        {
          provide: getRepositoryToken(Producto),
          useValue: mockProductoRepository,
        },
        {
          provide: getRepositoryToken(Sucursal),
          useValue: mockSucursalRepository,
        },
        {
          provide: getRepositoryToken(User),
          useValue: mockUserRepository,
        },
      ],
    }).compile();

    service = module.get<EntregasService>(EntregasService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('updateItems', () => {
    it('recalculates provider stock when proveedorId changes on an entrega already added to stock', async () => {
      const oldProdProv = {
        id: 'prod-prov-old',
        nombre: 'Bizcocho',
        proveedorId: 'prov-1',
        cantidad: 5,
        disponible: true,
        contable: true,
        precioCosto: 83,
      };
      const newProdProv = {
        id: 'prod-prov-new',
        nombre: 'Bizcocho',
        proveedorId: 'prov-2',
        cantidad: 10,
        disponible: true,
        contable: true,
        precioCosto: 83,
      };
      const entrega = {
        id: 'ent-1',
        proveedorId: 'prov-1',
        sucursalId: 'suc-1',
        estadoPago: 'pendiente_pago',
        agregadoAlStock: true,
        totalCosto: 249,
        proveedor: { id: 'prov-1', name: 'Proveedor 1' },
        items: [
          {
            id: 'item-1',
            entregaId: 'ent-1',
            productoId: 'prod-prov-old',
            nombre: 'Bizcocho',
            cantidad: 3,
            precioCosto: 83,
            producto: oldProdProv,
          },
        ],
      };

      mockEntregaRepository.findOne
        .mockResolvedValueOnce(entrega)
        .mockResolvedValueOnce({ ...entrega, proveedorId: 'prov-2' });
      mockUserRepository.findOne.mockResolvedValue({
        id: 'prov-2',
        role: 'proveedor',
        isProvider: false,
        activo: true,
        eliminado: false,
      });
      mockProductoRepository.findOne.mockResolvedValue(oldProdProv);
      mockProductoRepository.createQueryBuilder
        .mockReturnValueOnce(createQbMock(newProdProv))
        .mockReturnValueOnce(createQbMock(newProdProv));

      await service.updateItems('ent-1', {
        proveedorId: 'prov-2',
        items: [{ id: 'item-1', productoId: 'prod-prov-old', cantidad: 3 }],
      });

      expect(oldProdProv.cantidad).toBe(8);
      expect(newProdProv.cantidad).toBe(7);
      expect(mockEntregaRepository.save).toHaveBeenCalledWith(
        expect.objectContaining({ proveedorId: 'prov-2', totalCosto: 249 })
      );
    });
  });

  describe('remove', () => {
    it('reverts store and provider stock when admin deletes an entrega already added to stock', async () => {
      const internalProd = {
        id: 'prod-internal',
        nombre: 'Bizcocho',
        proveedorId: null,
        sucursalId: 'suc-1',
        cantidad: 5,
        disponible: true,
        contable: true,
      };
      const provProd = {
        id: 'prod-prov',
        nombre: 'Bizcocho',
        proveedorId: 'prov-1',
        cantidad: 2,
        disponible: true,
        contable: true,
      };
      const entrega = {
        id: 'ent-1',
        proveedorId: 'prov-1',
        sucursalId: 'suc-1',
        estadoPago: 'pendiente_pago',
        agregadoAlStock: true,
        items: [
          {
            id: 'item-1',
            productoId: 'prod-prov',
            nombre: 'Bizcocho',
            cantidad: 3,
            producto: provProd,
          },
        ],
      };

      mockEntregaRepository.findOne.mockResolvedValue(entrega);
      mockProductoRepository.createQueryBuilder.mockReturnValueOnce(createQbMock(internalProd));

      const res = await service.remove('ent-1', { id: 'admin-1', role: 'admin', username: 'admin' } as never);

      expect(internalProd.cantidad).toBe(2);
      expect(provProd.cantidad).toBe(5);
      expect(mockEntregaItemRepository.remove).toHaveBeenCalledWith(entrega.items);
      expect(mockEntregaRepository.delete).toHaveBeenCalledWith('ent-1');
      expect(res).toEqual({ message: 'Entrega eliminada correctamente' });
    });

    it('rejects non-admin deletion when entrega was already added to stock', async () => {
      mockEntregaRepository.findOne.mockResolvedValue({
        id: 'ent-1',
        proveedorId: 'prov-1',
        estadoPago: 'pendiente_pago',
        agregadoAlStock: true,
        items: [],
      });

      await expect(
        service.remove('ent-1', { id: 'prov-1', role: 'proveedor', username: 'prov' } as never)
      ).rejects.toThrow(BadRequestException);
    });
  });
});
