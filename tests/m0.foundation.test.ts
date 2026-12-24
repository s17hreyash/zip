import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createPrismaClient } from '../src/shared/db.js';
import { loadDotEnvIfPresent, parseEnv } from '../src/shared/env.js';
import { createLogger } from '../src/shared/logger.js';

loadDotEnvIfPresent('.env');

describe('M0 — Foundation (App, Env, Redaction)', () => {
  it('GET /health/live returns 200', async () => {
    const app = buildApp({
      logger: createLogger('silent'),
      checkDatabaseReady: async () => true,
    });
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { status: 'ok' } });
  });

  it('GET /health/ready returns 503 when database is unreachable', async () => {
    const app = buildApp({
      logger: createLogger('silent'),
      checkDatabaseReady: async () => {
        throw new Error('connection refused');
      },
    });
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    await app.close();
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
  });

  it('missing or invalid DATABASE_URL fails startup loudly with Zod error', () => {
    expect(() => parseEnv({})).toThrow(/DATABASE_URL/i);
    expect(() => parseEnv({ DATABASE_URL: 'mysql://localhost/db' })).toThrow(/postgresql/i);
  });

  it('logger redacts phone numbers, OTPs, PINs, passwords, tokens, and DATABASE_URL', () => {
    let rawOutput = '';
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        rawOutput += chunk.toString();
        cb();
      },
    });
    const logger = createLogger('info', sink);
    logger.info({
      phone: '+919999900001',
      otp: '123456',
      pin: '4321',
      password: 'super-secret-password',
      token: 'secret-token',
      DATABASE_URL: 'postgresql://user:secret@localhost:5432/db',
    });

    expect(rawOutput).not.toContain('9999900001');
    expect(rawOutput).not.toContain('123456');
    expect(rawOutput).not.toContain('4321');
    expect(rawOutput).not.toContain('super-secret-password');
    expect(rawOutput).not.toContain('secret-token');
    expect(rawOutput).not.toContain('user:secret');
    expect(rawOutput).toContain('[REDACTED]');
  });
});

describe('M0 — PostgreSQL Integration & DB Constraints', () => {
  const testDbUrl = process.env.TEST_DATABASE_URL ?? '';

  it('GET /health/ready returns 200 against live TEST_DATABASE_URL', async () => {
    if (!testDbUrl) {
      throw new Error(
        'TEST_DATABASE_URL is not set. Configure a local PostgreSQL test database to run M0 DB tests.',
      );
    }
    const prisma = createPrismaClient(testDbUrl);
    try {
      const app = buildApp({
        logger: createLogger('silent'),
        checkDatabaseReady: async () => {
          await prisma.$queryRaw`SELECT 1`;
          return true;
        },
      });
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      await app.close();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ data: { status: 'ready', database: 'up' } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('composite FK prevents linking an order in Cafe A to a menu_item from Cafe B', async () => {
    if (!testDbUrl) {
      throw new Error('TEST_DATABASE_URL is not set.');
    }
    const prisma = createPrismaClient(testDbUrl);
    const suffix = randomUUID().slice(0, 6);
    let cafeAId: string | undefined;
    let cafeBId: string | undefined;

    try {
      const cafeA = await prisma.cafe.create({
        data: { slug: `test-a-${suffix}`, name: 'Cafe A', invoiceCafeCode: 'A1' },
      });
      const cafeB = await prisma.cafe.create({
        data: { slug: `test-b-${suffix}`, name: 'Cafe B', invoiceCafeCode: 'B1' },
      });
      cafeAId = cafeA.id;
      cafeBId = cafeB.id;

      const catB = await prisma.menuCategory.create({
        data: { cafeId: cafeB.id, name: 'Coffee' },
      });
      const itemB = await prisma.menuItem.create({
        data: { cafeId: cafeB.id, categoryId: catB.id, name: 'Latte', basePricePaise: 15000 },
      });
      const orderA = await prisma.order.create({
        data: {
          cafeId: cafeA.id,
          businessDate: new Date('2026-12-25'),
          orderNumber: 'WB-001',
          channel: 'COUNTER',
          orderStatus: 'PREPARING',
          idempotencyKey: randomUUID(),
          subtotalPaise: 15000,
          totalPaise: 15000,
          taxPricingModeSnapshot: 'INCLUSIVE',
        },
      });

      await expect(
        prisma.orderItem.create({
          data: {
            cafeId: cafeA.id,
            orderId: orderA.id,
            menuItemId: itemB.id,
            itemNameSnapshot: 'Latte',
            unitPricePaiseSnapshot: 15000,
            quantity: 1,
            taxRateBpsSnapshot: 0,
            lineTotalPaise: 15000,
            prepTimeMinSnapshot: 4,
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);
    } finally {
      if (cafeAId) {
        await prisma.orderItem.deleteMany({ where: { cafeId: cafeAId } });
        await prisma.order.deleteMany({ where: { cafeId: cafeAId } });
        await prisma.cafe.deleteMany({ where: { id: cafeAId } });
      }
      if (cafeBId) {
        await prisma.menuItem.deleteMany({ where: { cafeId: cafeBId } });
        await prisma.menuCategory.deleteMany({ where: { cafeId: cafeBId } });
        await prisma.cafe.deleteMany({ where: { id: cafeBId } });
      }
      await prisma.$disconnect();
    }
  });

  it('CHECK constraints reject invoice_number > 16 chars and invalid invoice/payment XOR', async () => {
    if (!testDbUrl) {
      throw new Error('TEST_DATABASE_URL is not set.');
    }
    const prisma = createPrismaClient(testDbUrl);
    const suffix = randomUUID().slice(0, 6);
    let cafeId: string | undefined;

    try {
      const cafe = await prisma.cafe.create({
        data: { slug: `test-inv-${suffix}`, name: 'Cafe Inv', invoiceCafeCode: 'C1' },
      });
      cafeId = cafe.id;

      const device = await prisma.device.create({
        data: {
          cafeId: cafe.id,
          deviceCode: 'D1',
          label: 'Counter',
          deviceType: 'POS_COUNTER',
          osPlatform: 'windows',
        },
      });
      const series = await prisma.invoiceSeries.create({
        data: {
          cafeId: cafe.id,
          deviceId: device.id,
          financialYear: '2627',
          prefix: 'C1D1/2627',
        },
      });
      const table = await prisma.cafeTable.create({
        data: { cafeId: cafe.id, tableLabel: 'T1', qrTokenHash: randomUUID() },
      });
      const session = await prisma.tableSession.create({
        data: { cafeId: cafe.id, tableId: table.id },
      });
      const order = await prisma.order.create({
        data: {
          cafeId: cafe.id,
          businessDate: new Date('2026-12-25'),
          orderNumber: 'D1-001',
          channel: 'COUNTER',
          orderStatus: 'COMPLETED',
          idempotencyKey: randomUUID(),
          subtotalPaise: 10000,
          totalPaise: 10000,
          taxPricingModeSnapshot: 'INCLUSIVE',
        },
      });

      // > 16 characters must fail
      await expect(
        prisma.invoice.create({
          data: {
            cafeId: cafe.id,
            orderId: order.id,
            invoiceSeriesId: series.id,
            deviceId: device.id,
            financialYear: '2627',
            sequenceNumber: 1,
            invoiceNumber: 'C1D1/2627/0000001', // 17 chars!
            taxableAmountPaise: 10000,
            totalPaise: 10000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/check|constraint|invoices_invoice_number_len_chk/i);

      // Both orderId and tableSessionId set must fail XOR check
      await expect(
        prisma.invoice.create({
          data: {
            cafeId: cafe.id,
            orderId: order.id,
            tableSessionId: session.id,
            invoiceSeriesId: series.id,
            deviceId: device.id,
            financialYear: '2627',
            sequenceNumber: 1,
            invoiceNumber: 'C1D1/2627/000001', // 16 chars
            taxableAmountPaise: 10000,
            totalPaise: 10000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/check|constraint|invoices_target_xor_chk/i);

      // Neither orderId nor tableSessionId set on payment must fail XOR check
      await expect(
        prisma.payment.create({
          data: {
            cafeId: cafe.id,
            method: 'CASH',
            status: 'PAID',
            amountPaise: 10000,
          },
        }),
      ).rejects.toThrow(/check|constraint|payments_target_xor_chk/i);
    } finally {
      if (cafeId) {
        await prisma.payment.deleteMany({ where: { cafeId } });
        await prisma.invoice.deleteMany({ where: { cafeId } });
        await prisma.order.deleteMany({ where: { cafeId } });
        await prisma.tableSession.deleteMany({ where: { cafeId } });
        await prisma.cafeTable.deleteMany({ where: { cafeId } });
        await prisma.invoiceSeries.deleteMany({ where: { cafeId } });
        await prisma.device.deleteMany({ where: { cafeId } });
        await prisma.cafe.deleteMany({ where: { id: cafeId } });
      }
      await prisma.$disconnect();
    }
  });
});
