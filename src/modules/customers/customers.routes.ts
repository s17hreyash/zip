import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { hashToken } from '../../shared/crypto.js';
import { normalizePhone } from '../../shared/phone.js';
import { AppError } from '../../shared/types.js';
import type { WhatsAppAdapter } from '../whatsapp/whatsapp.adapter.js';
import {
  authenticateCustomerToken,
  getCustomerMe,
  logoutCustomer,
  recordCustomerConsent,
  requestCustomerOtp,
  verifyCustomerOtp,
  type CustomerAuthConfig,
} from './customers.service.js';

export interface CustomerRoutesDeps {
  prisma: PrismaClient;
  whatsapp: WhatsAppAdapter;
  customerAuthConfig: CustomerAuthConfig;
  cookieSecure: boolean;
}

export function getCustomerCookieName(cookieSecure: boolean): string {
  return cookieSecure ? '__Host-zip_customer' : 'zip_customer';
}

const otpRequestSchema = z
  .object({
    phone: z.string().trim().min(10).max(20),
  })
  .strict();

const otpVerifySchema = z
  .object({
    phone: z.string().trim().min(10).max(20),
    otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits.'),
    displayName: z.string().trim().min(1).max(80).optional(),
    transactionalConsent: z.boolean().optional(),
    marketingOptIn: z.boolean().optional(),
  })
  .strict();

const consentSchema = z
  .object({
    purpose: z.enum([
      'TRANSACTIONAL_WHATSAPP',
      'MARKETING_OPT_IN',
      'FEEDBACK_CONTACT_OPT_IN',
      'LIVE_LOCATION_SESSION',
    ]),
    granted: z.boolean(),
  })
  .strict();

interface RateBucket {
  count: number;
  resetAt: number;
}

function consumeBucket(store: Map<string, RateBucket>, key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const current = store.get(key);
  if (!current || current.resetAt <= now) {
    if (store.size > 2048) {
      for (const [k, v] of store) {
        if (v.resetAt <= now) store.delete(k);
      }
    }
    store.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  current.count += 1;
  return current.count <= max;
}

export async function registerCustomerRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: CustomerRoutesDeps,
) {
  const cookieName = getCustomerCookieName(deps.cookieSecure);

  // Separate per-IP and per-(cafe + hashed-phone) rate-limit buckets.
  // Phone numbers are SHA-256 hashed before use as keys so raw phones never sit in memory keys.
  const reqIpBuckets = new Map<string, RateBucket>();
  const reqPhoneBuckets = new Map<string, RateBucket>();
  const verifyIpBuckets = new Map<string, RateBucket>();
  const verifyPhoneBuckets = new Map<string, RateBucket>();

  // Busy cafe Wi-Fi shares one IP across many customers: generous per-IP limits, strict per-phone limits.
  const reqIpMax = deps.customerAuthConfig.otpRequestMaxPerIp ?? 100;
  const reqPhoneMax = deps.customerAuthConfig.otpRequestMaxPerPhone ?? 3;
  const verifyIpMax = deps.customerAuthConfig.otpVerifyMaxPerIp ?? 200;
  const verifyPhoneMax = deps.customerAuthConfig.otpVerifyMaxPerPhone ?? 10;

  async function requireCustomerAuth(req: FastifyRequest, _reply: FastifyReply) {
    const rawCookie = req.cookies[cookieName];
    if (!rawCookie) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Customer verification required.');
    }
    const auth = await authenticateCustomerToken(deps.prisma, rawCookie);
    if (!auth) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Customer session is invalid or expired.');
    }
    req.customerAuth = auth;
  }

  app.post('/api/v1/public/:cafeSlug/auth/otp/request', async (req, reply) => {
    const params = z.object({ cafeSlug: z.string().min(1).max(60) }).safeParse(req.params);
    const body = otpRequestSchema.safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid OTP request payload.');
    }

    if (!consumeBucket(reqIpBuckets, `req_ip:${req.ip}`, reqIpMax, 15 * 60_000)) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many verification requests. Please try again later.');
    }

    const phoneNormalized = normalizePhone(body.data.phone);
    const phoneKey = `req_phone:${params.data.cafeSlug}:${hashToken(phoneNormalized).slice(0, 24)}`;
    if (!consumeBucket(reqPhoneBuckets, phoneKey, reqPhoneMax, 10 * 60_000)) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many verification codes requested for this number.');
    }

    const result = await requestCustomerOtp(
      deps.prisma,
      deps.whatsapp,
      deps.customerAuthConfig,
      { cafeSlug: params.data.cafeSlug, phone: phoneNormalized },
    );

    // Explicitly omit phoneNormalized and any OTP from the response and logs.
    return reply.code(200).send({
      data: {
        challengeIssued: result.challengeIssued,
        expiresAt: result.expiresAt,
        ttlMin: result.ttlMin,
      },
      meta: { requestId: req.id },
    });
  });

  app.post('/api/v1/public/:cafeSlug/auth/otp/verify', async (req, reply) => {
    const params = z.object({ cafeSlug: z.string().min(1).max(60) }).safeParse(req.params);
    const body = otpVerifySchema.safeParse(req.body);
    if (!params.success || !body.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid OTP verification payload.');
    }

    if (!consumeBucket(verifyIpBuckets, `ver_ip:${req.ip}`, verifyIpMax, 15 * 60_000)) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many verification attempts. Please try again later.');
    }

    const phoneNormalized = normalizePhone(body.data.phone);
    const phoneKey = `ver_phone:${params.data.cafeSlug}:${hashToken(phoneNormalized).slice(0, 24)}`;
    if (!consumeBucket(verifyPhoneBuckets, phoneKey, verifyPhoneMax, 10 * 60_000)) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many verification attempts for this number.');
    }

    const verified = await verifyCustomerOtp(deps.prisma, deps.customerAuthConfig, {
      cafeSlug: params.data.cafeSlug,
      phone: phoneNormalized,
      otp: body.data.otp,
      ...(body.data.displayName !== undefined ? { displayName: body.data.displayName } : {}),
      ...(body.data.transactionalConsent !== undefined
        ? { transactionalConsent: body.data.transactionalConsent }
        : {}),
      ...(body.data.marketingOptIn !== undefined ? { marketingOptIn: body.data.marketingOptIn } : {}),
    });

    reply.setCookie(cookieName, verified.rawToken, {
      httpOnly: true,
      secure: deps.cookieSecure,
      sameSite: 'lax',
      path: '/',
      expires: verified.expiresAt,
    });

    return reply.code(200).send({
      data: {
        customer: verified.customer,
        cafe: verified.cafe,
        consents: verified.consents,
      },
      meta: { requestId: req.id },
    });
  });

  app.post(
    '/api/v1/customer/logout',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      await logoutCustomer(deps.prisma, req.customerAuth!);
      reply.clearCookie(cookieName, {
        httpOnly: true,
        secure: deps.cookieSecure,
        sameSite: 'lax',
        path: '/',
      });
      return reply.code(200).send({
        data: { loggedOut: true },
        meta: { requestId: req.id },
      });
    },
  );

  app.get(
    '/api/v1/customer/me',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const me = await getCustomerMe(deps.prisma, req.customerAuth!);
      return reply.code(200).send({
        data: me,
        meta: { requestId: req.id },
      });
    },
  );

  app.post(
    '/api/v1/customer/consents',
    { preHandler: [requireCustomerAuth] },
    async (req, reply) => {
      const body = consentSchema.safeParse(req.body);
      if (!body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid consent payload.');
      }
      const updated = await recordCustomerConsent(
        deps.prisma,
        deps.customerAuthConfig,
        req.customerAuth!,
        body.data,
      );
      return reply.code(201).send({
        data: updated,
        meta: { requestId: req.id },
      });
    },
  );
}
