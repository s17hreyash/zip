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
    const app = await buildApp({
      logger: createLogger('silent'),
      checkDatabaseReady: async () => true,
    });
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: { status: 'ok' } });
  });

  it('GET /health/ready returns 503 when database is unreachable', async () => {
    const app = await buildApp({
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

  it('logger redacts phones, OTPs, PINs, and tokens at ANY depth including inside arrays', () => {
    let rawOutput = '';
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        rawOutput += chunk.toString();
        cb();
      },
    });
    const logger = createLogger('info', sink);
    logger.info({
      level1: {
        level2: {
          level3: {
            phone: '+919876543210',
            otp: '654321',
            pin: '9988',
          },
        },
      },
      customers: [{ phoneNormalized: '+919876500001' }, { contact: { phone: '+919876500002' } }],
      nestedArrays: [
        [
          {
            trackingToken: 'trk_deep_secret_111',
            receiptQrToken: 'rcp_deep_secret_222',
            tableQrToken: 'tbl_deep_secret_333',
            resetToken: 'rst_deep_secret_444',
          },
        ],
      ],
    });

    for (const secret of [
      '9876543210',
      '654321',
      '9988',
      '9876500001',
      '9876500002',
      'trk_deep_secret_111',
      'rcp_deep_secret_222',
      'tbl_deep_secret_333',
      'rst_deep_secret_444',
    ]) {
      expect(rawOutput).not.toContain(secret);
    }
    expect(rawOutput).toContain('[REDACTED]');
  });

  it('request logs redact tracking, receipt QR, table QR, reset tokens and strip query strings', async () => {
    let rawOutput = '';
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        rawOutput += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({
      logger: createLogger('info', sink),
      checkDatabaseReady: async () => true,
    });

    app.get('/api/v1/public/orders/:trackingToken', async () => ({ ok: true }));
    app.get('/api/v1/public/orders/:trackingToken/stream', async () => ({ ok: true }));
    app.post('/api/v1/public/receipts/:receiptQrToken/claim', async () => ({ ok: true }));
    app.get('/api/v1/public/:cafeSlug/tables/:qrToken', async () => ({ ok: true }));
    app.post('/api/v1/auth/staff/password-reset/:resetToken', async () => ({ ok: true }));

    await app.inject({
      method: 'GET',
      url: '/api/v1/public/orders/trk_live_secret_abc?phone=%2B919876543210&foo=bar',
    });
    await app.inject({
      method: 'GET',
      url: '/api/v1/public/orders/trk_live_secret_mno/stream?lastEventId=12',
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/public/receipts/rcp_live_secret_def/claim?token=qs_secret_999',
    });
    await app.inject({
      method: 'GET',
      url: '/api/v1/public/demo-cafe/tables/tbl_live_secret_ghi?session=xyz_secret',
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/staff/password-reset/rst_live_secret_jkl?debug=1',
    });

    await app.close();

    for (const leaked of [
      'trk_live_secret_abc',
      'trk_live_secret_mno',
      'rcp_live_secret_def',
      'tbl_live_secret_ghi',
      'rst_live_secret_jkl',
      '9876543210',
      'foo=bar',
      'qs_secret_999',
      'xyz_secret',
      'lastEventId=12',
      'debug=1',
      '?',
    ]) {
      expect(rawOutput).not.toContain(leaked);
    }
    expect(rawOutput).toContain('[REDACTED]');
  });

  it('404 not-found logs and response body do not leak tokens or query strings', async () => {
    let rawOutput = '';
    const sink = new Writable({
      write(chunk, _encoding, cb) {
        rawOutput += chunk.toString();
        cb();
      },
    });
    const app = await buildApp({
      logger: createLogger('info', sink),
      checkDatabaseReady: async () => true,
    });

    app.get('/api/v1/boom', async () => {
      throw new Error(
        'Failed loading /api/v1/public/orders/trk_err_secret_777?phone=%2B919811122233',
      );
    });

    const missingUrls = [
      '/api/v1/public/orders/trk_404_secret_aaa?phone=%2B919811122233',
      '/api/v1/public/receipts/rcp_404_secret_bbb/claim?token=qs_404_ccc',
      '/api/v1/public/demo-cafe/tables/tbl_404_secret_ddd?foo=bar',
      '/api/v1/auth/staff/password-reset/rst_404_secret_eee?debug=1',
    ];

    const bodies: string[] = [];
    for (const url of missingUrls) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      bodies.push(res.body);
    }

    const errRes = await app.inject({
      method: 'GET',
      url: '/api/v1/boom?token=qs_boom_fff',
    });
    expect(errRes.statusCode).toBe(500);
    bodies.push(errRes.body);

    await app.close();

    const combined = `${rawOutput}\n${bodies.join('\n')}`;
    for (const leaked of [
      'trk_404_secret_aaa',
      'rcp_404_secret_bbb',
      'tbl_404_secret_ddd',
      'rst_404_secret_eee',
      'trk_err_secret_777',
      'qs_404_ccc',
      'qs_boom_fff',
      '9811122233',
      'foo=bar',
      'debug=1',
      '?',
    ]) {
      expect(combined).not.toContain(leaked);
    }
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
      const app = await buildApp({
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

  it('composite FKs prevent cross-cafe links for orders, payments, and invoices', async () => {
    if (!testDbUrl) {
      throw new Error('TEST_DATABASE_URL is not set.');
    }
    const prisma = createPrismaClient(testDbUrl);
    const suffix = randomUUID().slice(0, 6);
    let cafeAId: string | undefined;
    let cafeBId: string | undefined;

    try {
      const cafeA = await prisma.cafe.create({
        data: { slug: `xcafe-a-${suffix}`, name: 'XCafe A', invoiceCafeCode: 'X1' },
      });
      const cafeB = await prisma.cafe.create({
        data: { slug: `xcafe-b-${suffix}`, name: 'XCafe B', invoiceCafeCode: 'X2' },
      });
      cafeAId = cafeA.id;
      cafeBId = cafeB.id;

      // Entities belonging to Cafe B
      const customerB = await prisma.customer.create({
        data: {
          cafeId: cafeB.id,
          phoneNormalized: `+9198000${Math.floor(10000 + Math.random() * 89999)}`,
          phoneVerificationStatus: 'VERIFIED_WHATSAPP',
        },
      });
      const tableB = await prisma.cafeTable.create({
        data: { cafeId: cafeB.id, tableLabel: 'T1', qrTokenHash: randomUUID() },
      });
      const sessionB = await prisma.tableSession.create({
        data: { cafeId: cafeB.id, tableId: tableB.id },
      });
      const deviceB = await prisma.device.create({
        data: {
          cafeId: cafeB.id,
          deviceCode: 'D1',
          label: 'B Counter',
          deviceType: 'POS_COUNTER',
          osPlatform: 'windows',
        },
      });
      const menuVersionB = await prisma.menuVersion.create({
        data: { cafeId: cafeB.id, versionNumber: 1, isPublished: true, snapshotJson: {} },
      });
      const seriesB = await prisma.invoiceSeries.create({
        data: { cafeId: cafeB.id, deviceId: deviceB.id, financialYear: '2627', prefix: 'X2D1/2627' },
      });
      const orderB = await prisma.order.create({
        data: {
          cafeId: cafeB.id,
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

      // Entities belonging to Cafe A
      const deviceA = await prisma.device.create({
        data: {
          cafeId: cafeA.id,
          deviceCode: 'D1',
          label: 'A Counter',
          deviceType: 'POS_COUNTER',
          osPlatform: 'windows',
        },
      });
      const seriesA = await prisma.invoiceSeries.create({
        data: { cafeId: cafeA.id, deviceId: deviceA.id, financialYear: '2627', prefix: 'X1D1/2627' },
      });

      // Orders cross-cafe links
      await expect(
        prisma.order.create({
          data: {
            cafeId: cafeA.id,
            customerId: customerB.id,
            businessDate: new Date('2026-12-25'),
            orderNumber: 'D1-101',
            channel: 'TAKEAWAY',
            orderStatus: 'PREPARING',
            idempotencyKey: randomUUID(),
            subtotalPaise: 10000,
            totalPaise: 10000,
            taxPricingModeSnapshot: 'INCLUSIVE',
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      await expect(
        prisma.order.create({
          data: {
            cafeId: cafeA.id,
            tableId: tableB.id,
            businessDate: new Date('2026-12-25'),
            orderNumber: 'D1-102',
            channel: 'TABLE_QR',
            orderStatus: 'PREPARING',
            idempotencyKey: randomUUID(),
            subtotalPaise: 10000,
            totalPaise: 10000,
            taxPricingModeSnapshot: 'INCLUSIVE',
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      await expect(
        prisma.order.create({
          data: {
            cafeId: cafeA.id,
            menuVersionId: menuVersionB.id,
            businessDate: new Date('2026-12-25'),
            orderNumber: 'D1-103',
            channel: 'COUNTER',
            orderStatus: 'PREPARING',
            idempotencyKey: randomUUID(),
            subtotalPaise: 10000,
            totalPaise: 10000,
            taxPricingModeSnapshot: 'INCLUSIVE',
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      await expect(
        prisma.order.create({
          data: {
            cafeId: cafeA.id,
            originDeviceId: deviceB.id,
            businessDate: new Date('2026-12-25'),
            orderNumber: 'D1-104',
            channel: 'COUNTER',
            orderStatus: 'PREPARING',
            idempotencyKey: randomUUID(),
            subtotalPaise: 10000,
            totalPaise: 10000,
            taxPricingModeSnapshot: 'INCLUSIVE',
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      // Payments cross-cafe links
      await expect(
        prisma.payment.create({
          data: {
            cafeId: cafeA.id,
            orderId: orderB.id,
            method: 'CASH',
            status: 'PAID',
            amountPaise: 10000,
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      await expect(
        prisma.payment.create({
          data: {
            cafeId: cafeA.id,
            tableSessionId: sessionB.id,
            method: 'UPI',
            status: 'PAID',
            amountPaise: 10000,
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      // Invoices cross-cafe links
      await expect(
        prisma.invoice.create({
          data: {
            cafeId: cafeA.id,
            orderId: orderB.id,
            invoiceSeriesId: seriesA.id,
            deviceId: deviceA.id,
            financialYear: '2627',
            sequenceNumber: 1,
            invoiceNumber: 'X1D1/2627/000001',
            taxableAmountPaise: 10000,
            totalPaise: 10000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      await expect(
        prisma.invoice.create({
          data: {
            cafeId: cafeA.id,
            tableSessionId: sessionB.id,
            invoiceSeriesId: seriesA.id,
            deviceId: deviceA.id,
            financialYear: '2627',
            sequenceNumber: 2,
            invoiceNumber: 'X1D1/2627/000002',
            taxableAmountPaise: 10000,
            totalPaise: 10000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);

      // Cafe A invoice referencing Cafe B invoice_series
      const orderA = await prisma.order.create({
        data: {
          cafeId: cafeA.id,
          businessDate: new Date('2026-12-25'),
          orderNumber: 'D1-105',
          channel: 'COUNTER',
          orderStatus: 'COMPLETED',
          idempotencyKey: randomUUID(),
          subtotalPaise: 10000,
          totalPaise: 10000,
          taxPricingModeSnapshot: 'INCLUSIVE',
        },
      });
      await expect(
        prisma.invoice.create({
          data: {
            cafeId: cafeA.id,
            orderId: orderA.id,
            invoiceSeriesId: seriesB.id,
            deviceId: deviceA.id,
            financialYear: '2627',
            sequenceNumber: 3,
            invoiceNumber: 'X1D1/2627/000003',
            taxableAmountPaise: 10000,
            totalPaise: 10000,
            issuedAt: new Date(),
          },
        }),
      ).rejects.toThrow(/foreign key|P2003/i);
    } finally {
      for (const id of [cafeAId, cafeBId]) {
        if (!id) continue;
        await prisma.payment.deleteMany({ where: { cafeId: id } });
        await prisma.invoice.deleteMany({ where: { cafeId: id } });
        await prisma.order.deleteMany({ where: { cafeId: id } });
        await prisma.tableSession.deleteMany({ where: { cafeId: id } });
        await prisma.cafeTable.deleteMany({ where: { cafeId: id } });
        await prisma.invoiceSeries.deleteMany({ where: { cafeId: id } });
        await prisma.menuVersion.deleteMany({ where: { cafeId: id } });
        await prisma.customer.deleteMany({ where: { cafeId: id } });
        await prisma.device.deleteMany({ where: { cafeId: id } });
        await prisma.cafe.deleteMany({ where: { id } });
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
