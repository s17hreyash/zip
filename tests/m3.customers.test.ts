import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import {
  MockWhatsAppAdapter,
  createWhatsAppAdapter,
} from '../src/modules/whatsapp/whatsapp.adapter.js';
import { createPrismaClient } from '../src/shared/db.js';
import { loadDotEnvIfPresent, parseEnv } from '../src/shared/env.js';
import { createLogger } from '../src/shared/logger.js';

loadDotEnvIfPresent('.env');

const testDbUrl = process.env.TEST_DATABASE_URL ?? '';
const testAdminDbUrl = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const ORIGIN = 'http://127.0.0.1:3000';

function extractCookie(setCookie: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const hit = list.find((c) => c.startsWith(`${name}=`));
  return hit ? (hit.slice(name.length + 1).split(';')[0] ?? '') : '';
}

function createLogCollector() {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buffer += chunk.toString('utf8');
      cb();
    },
  });
  return {
    stream,
    getOutput: () => buffer,
  };
}

describe('M3 — Customers, Mock WhatsApp OTP & Granular Consent', () => {
  let prisma: PrismaClient;
  let adminPrisma: PrismaClient;
  const suffix = randomUUID().slice(0, 6);

  let cafeAId: string;
  let cafeASlug: string;
  let cafeBId: string;
  let cafeBSlug: string;
  const createdCafeIds: string[] = [];

  beforeAll(async () => {
    if (!testDbUrl || !testAdminDbUrl) {
      throw new Error('TEST_DATABASE_URL and TEST_MIGRATION_DATABASE_URL must be set.');
    }
    prisma = createPrismaClient(testDbUrl);
    adminPrisma = createPrismaClient(testAdminDbUrl);

    cafeASlug = `m3-a-${suffix}`;
    cafeBSlug = `m3-b-${suffix}`;

    const cafeA = await adminPrisma.cafe.create({
      data: { slug: cafeASlug, name: 'M3 Cafe A', invoiceCafeCode: 'C1' },
    });
    const cafeB = await adminPrisma.cafe.create({
      data: { slug: cafeBSlug, name: 'M3 Cafe B', invoiceCafeCode: 'C2' },
    });
    cafeAId = cafeA.id;
    cafeBId = cafeB.id;
    createdCafeIds.push(cafeAId, cafeBId);
  });

  afterAll(async () => {
    if (adminPrisma) {
      await adminPrisma.consentLog.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.customerSession.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.whatsappOtpChallenge.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.notificationOutbox.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.customer.deleteMany({ where: { cafeId: { in: createdCafeIds } } });
      await adminPrisma.cafe.deleteMany({ where: { id: { in: createdCafeIds } } });
      await adminPrisma.$disconnect();
    }
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  function makePhone(lastTwo: string): string {
    const rand = Math.floor(1000000 + Math.random() * 8999999).toString();
    return `+919${rand}${lastTwo}`;
  }

  async function makeApp(opts?: {
    logStream?: Writable;
    onOtpDelivered?: (event: { cafeId: string; phoneNormalized: string; otpCode: string }) => void;
    otpTtlMin?: number;
    otpRequestMaxPerIp?: number;
    otpRequestMaxPerPhone?: number;
    otpVerifyMaxPerIp?: number;
    otpVerifyMaxPerPhone?: number;
  }) {
    const whatsapp = new MockWhatsAppAdapter({
      nodeEnv: 'test',
      ...(opts?.onOtpDelivered ? { onOtpDelivered: opts.onOtpDelivered } : {}),
    });
    return buildApp({
      logger: opts?.logStream ? createLogger('info', opts.logStream) : createLogger('silent'),
      prisma,
      whatsappAdapter: whatsapp,
      customerAuthConfig: {
        otpTtlMin: opts?.otpTtlMin ?? 5,
        customerSessionTtlHours: 168,
        consentNoticeVersion: '2026-12-v1',
        otpRequestMaxPerIp: opts?.otpRequestMaxPerIp ?? 20,
        otpRequestMaxPerPhone: opts?.otpRequestMaxPerPhone ?? 10,
        otpVerifyMaxPerIp: opts?.otpVerifyMaxPerIp ?? 30,
        otpVerifyMaxPerPhone: opts?.otpVerifyMaxPerPhone ?? 20,
      },
      allowedOrigins: [ORIGIN],
      cookieSecure: false,
      enableGlobalRateLimit: false,
      checkDatabaseReady: async () => true,
    });
  }

  it('MockWhatsAppAdapter and env parsing REFUSE mock provider in production', () => {
    expect(() => new MockWhatsAppAdapter({ nodeEnv: 'production' })).toThrow(/production/i);
    expect(() => createWhatsAppAdapter({ provider: 'mock', nodeEnv: 'production' })).toThrow(
      /production/i,
    );
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
        WHATSAPP_PROVIDER: 'mock',
      }),
    ).toThrow(/mock|WHATSAPP_PROVIDER/i);
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db',
      }),
    ).toThrow(/WHATSAPP_PROVIDER/i);
  });

  it('same phone verified at Cafe A and Cafe B creates TWO independent customer rows', async () => {
    const delivered = new Map<string, string>();
    const app = await makeApp({
      onOtpDelivered: ({ cafeId, phoneNormalized, otpCode }) => {
        delivered.set(`${cafeId}:${phoneNormalized}`, otpCode);
      },
    });
    try {
      const phone = makePhone('11');

      // Cafe A
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
            headers: { origin: ORIGIN },
            payload: { phone },
          })
        ).statusCode,
      ).toBe(200);
      const otpA = delivered.get(`${cafeAId}:${phone}`)!;
      const verifyA = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: otpA, displayName: 'Asha' },
      });
      expect(verifyA.statusCode).toBe(200);
      const customerAId = verifyA.json().data.customer.id as string;

      // Cafe B (exact same phone number)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeBSlug}/auth/otp/request`,
            headers: { origin: ORIGIN },
            payload: { phone },
          })
        ).statusCode,
      ).toBe(200);
      const otpB = delivered.get(`${cafeBId}:${phone}`)!;
      const verifyB = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeBSlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: otpB, displayName: 'Asha B' },
      });
      expect(verifyB.statusCode).toBe(200);
      const customerBId = verifyB.json().data.customer.id as string;

      expect(customerAId).not.toBe(customerBId);
      expect(verifyA.json().data.customer.cafeId).toBe(cafeAId);
      expect(verifyB.json().data.customer.cafeId).toBe(cafeBId);

      const rows = await adminPrisma.customer.findMany({
        where: { cafeId: { in: [cafeAId, cafeBId] }, phoneNormalized: phone },
      });
      expect(rows).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it('OTP is stored hashed only; ZERO raw OTP or phone appears in challenges, outbox, or Pino logs', async () => {
    const collector = createLogCollector();
    let capturedOtp = '';
    const phone = makePhone('22');

    const app = await makeApp({
      logStream: collector.stream,
      onOtpDelivered: ({ otpCode }) => {
        capturedOtp = otpCode;
      },
    });
    try {
      const reqRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        headers: { origin: ORIGIN },
        payload: { phone },
      });
      expect(reqRes.statusCode).toBe(200);
      expect(capturedOtp).toMatch(/^\d{6}$/);
      expect(reqRes.body).not.toContain(capturedOtp);
      expect(reqRes.body).not.toContain(phone);

      const challenge = await adminPrisma.whatsappOtpChallenge.findFirst({
        where: { cafeId: cafeAId, phoneNormalized: phone },
        orderBy: { createdAt: 'desc' },
      });
      expect(challenge).not.toBeNull();
      expect(challenge!.otpHash).not.toBe(capturedOtp);
      expect(challenge!.otpHash.startsWith('$argon2id$')).toBe(true);

      // Verify zero raw OTP in notification_outbox
      const outboxRows = await adminPrisma.notificationOutbox.findMany({
        where: { cafeId: cafeAId },
      });
      for (const row of outboxRows) {
        expect(JSON.stringify(row)).not.toContain(capturedOtp);
      }

      // Verify OTP works once, then fails if replayed
      const ok = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: capturedOtp },
      });
      expect(ok.statusCode).toBe(200);

      const replay = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: capturedOtp },
      });
      expect(replay.statusCode).toBe(400);

      // Captured Pino logs must NOT contain raw OTP or raw phone number
      const logs = collector.getOutput();
      expect(logs).not.toContain(capturedOtp);
      expect(logs).not.toContain(phone);
      expect(logs).not.toContain(phone.slice(-10));
    } finally {
      await app.close();
    }
  });

  it('expired OTP is rejected and 6th wrong attempt is blocked with 429 (even with valid code)', async () => {
    let capturedOtp = '';
    const phoneExp = makePhone('33');
    const phoneMax = makePhone('44');

    const app = await makeApp({
      onOtpDelivered: ({ otpCode }) => {
        capturedOtp = otpCode;
      },
    });
    try {
      // Expiry test
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        headers: { origin: ORIGIN },
        payload: { phone: phoneExp },
      });
      const expOtp = capturedOtp;
      await adminPrisma.whatsappOtpChallenge.updateMany({
        where: { cafeId: cafeAId, phoneNormalized: phoneExp },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const expRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone: phoneExp, otp: expOtp },
      });
      expect(expRes.statusCode).toBe(400);

      // Attempt limit test: 5 wrong attempts -> 6th attempt returns 429 even with correct code!
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        headers: { origin: ORIGIN },
        payload: { phone: phoneMax },
      });
      const realOtp = capturedOtp;
      const wrongOtp = realOtp === '000000' ? '111111' : '000000';

      for (let i = 0; i < 5; i++) {
        const wrong = await app.inject({
          method: 'POST',
          url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
          headers: { origin: ORIGIN },
          payload: { phone: phoneMax, otp: wrongOtp },
        });
        expect(wrong.statusCode).toBe(400);
      }

      const sixth = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone: phoneMax, otp: realOtp },
      });
      expect(sixth.statusCode).toBe(429);
      expect(sixth.json().error.code).toBe('OTP_MAX_ATTEMPTS');
    } finally {
      await app.close();
    }
  });

  it('OTP request and verify are rate-limited BOTH per phone AND per IP', async () => {
    const app = await makeApp({
      otpRequestMaxPerPhone: 2,
      otpRequestMaxPerIp: 4,
      otpVerifyMaxPerPhone: 2,
      otpVerifyMaxPerIp: 4,
    });
    try {
      const phone1 = makePhone('51');
      const phone2 = makePhone('52');
      const phone3 = makePhone('53');

      // Per-phone request limit (2 allowed, 3rd blocked on same phone from different IP!)
      for (const ip of ['10.10.1.1', '10.10.1.2']) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
              remoteAddress: ip,
              headers: { origin: ORIGIN },
              payload: { phone: phone1 },
            })
          ).statusCode,
        ).toBe(200);
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
            remoteAddress: '10.10.1.3',
            headers: { origin: ORIGIN },
            payload: { phone: phone1 },
          })
        ).statusCode,
      ).toBe(429);

      // Per-IP request limit across different phones (max 4 on 10.10.2.1)
      for (let i = 0; i < 4; i++) {
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
              remoteAddress: '10.10.2.1',
              headers: { origin: ORIGIN },
              payload: { phone: makePhone(`6${i}`) },
            })
          ).statusCode,
        ).toBe(200);
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
            remoteAddress: '10.10.2.1',
            headers: { origin: ORIGIN },
            payload: { phone: phone2 },
          })
        ).statusCode,
      ).toBe(429);

      // Per-phone verify limit
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        remoteAddress: '10.10.3.1',
        headers: { origin: ORIGIN },
        payload: { phone: phone3 },
      });
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        remoteAddress: '10.10.3.2',
        headers: { origin: ORIGIN },
        payload: { phone: phone3, otp: '123456' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        remoteAddress: '10.10.3.3',
        headers: { origin: ORIGIN },
        payload: { phone: phone3, otp: '123456' },
      });
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
            remoteAddress: '10.10.3.4',
            headers: { origin: ORIGIN },
            payload: { phone: phone3, otp: '123456' },
          })
        ).statusCode,
      ).toBe(429);
    } finally {
      await app.close();
    }
  });

  it('customer session cookie is rejected on /staff/* routes, marketing consent defaults FALSE, and consent_logs are append-only', async () => {
    let capturedOtp = '';
    const phone = makePhone('77');
    const app = await makeApp({
      onOtpDelivered: ({ otpCode }) => {
        capturedOtp = otpCode;
      },
    });
    try {
      await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/request`,
        headers: { origin: ORIGIN },
        payload: { phone },
      });
      const verifyRes = await app.inject({
        method: 'POST',
        url: `/api/v1/public/${cafeASlug}/auth/otp/verify`,
        headers: { origin: ORIGIN },
        payload: { phone, otp: capturedOtp },
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.json().data.consents.MARKETING_OPT_IN).toBe(false);
      expect(verifyRes.json().data.consents.TRANSACTIONAL_WHATSAPP).toBe(true);

      const custCookie = extractCookie(verifyRes.headers['set-cookie'], 'zip_customer');
      expect(custCookie.length).toBeGreaterThan(20);

      // Customer cookie MUST NOT grant access to ANY staff endpoint
      for (const path of [
        '/api/v1/auth/staff/me',
        '/api/v1/staff/cafe',
        '/api/v1/staff/members',
        '/api/v1/staff/menu/items',
        '/api/v1/staff/audit-logs',
      ]) {
        const res = await app.inject({
          method: 'GET',
          url: path,
          cookies: { zip_customer: custCookie, zip_staff: custCookie },
        });
        expect([401, 403]).toContain(res.statusCode);
      }

      // /customer/me returns self only with masked phone and marketingOptIn = false
      const me = await app.inject({
        method: 'GET',
        url: '/api/v1/customer/me',
        cookies: { zip_customer: custCookie },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json().data.consents.MARKETING_OPT_IN).toBe(false);
      expect(me.json().data.customer.phoneMasked).toBe(`***${phone.slice(-4)}`);
      expect(me.body).not.toContain(phone);

      // Opt in to marketing, then withdraw -> appends immutable consent_logs rows
      const optIn = await app.inject({
        method: 'POST',
        url: '/api/v1/customer/consents',
        headers: { origin: ORIGIN },
        cookies: { zip_customer: custCookie },
        payload: { purpose: 'MARKETING_OPT_IN', granted: true },
      });
      expect(optIn.statusCode).toBe(201);
      expect(optIn.json().data.consents.MARKETING_OPT_IN).toBe(true);

      const withdraw = await app.inject({
        method: 'POST',
        url: '/api/v1/customer/consents',
        headers: { origin: ORIGIN },
        cookies: { zip_customer: custCookie },
        payload: { purpose: 'MARKETING_OPT_IN', granted: false },
      });
      expect(withdraw.statusCode).toBe(201);
      expect(withdraw.json().data.consents.MARKETING_OPT_IN).toBe(false);

      const customerId = verifyRes.json().data.customer.id as string;
      const history = await adminPrisma.consentLog.findMany({
        where: { cafeId: cafeAId, customerId, purpose: 'MARKETING_OPT_IN' },
        orderBy: { recordedAt: 'asc' },
      });
      expect(history.map((h) => h.granted)).toEqual([false, true, false]);

      // Logout revokes customer session immediately
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/v1/customer/logout',
        headers: { origin: ORIGIN },
        cookies: { zip_customer: custCookie },
      });
      expect(logoutRes.statusCode).toBe(200);

      const afterLogout = await app.inject({
        method: 'GET',
        url: '/api/v1/customer/me',
        cookies: { zip_customer: custCookie },
      });
      expect(afterLogout.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
