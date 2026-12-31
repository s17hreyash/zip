import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import type { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import type { Logger } from 'pino';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import type { AuthConfig } from './modules/auth/auth.service.js';
import { registerBillingRoutes } from './modules/billing/billing.routes.js';
import { registerCafeRoutes } from './modules/cafes/cafes.routes.js';
import { registerExpenseRoutes } from './modules/expenses/expenses.routes.js';
import { registerCustomerRoutes } from './modules/customers/customers.routes.js';
import type { CustomerAuthConfig } from './modules/customers/customers.service.js';
import { registerKitchenRoutes } from './modules/kitchen/kitchen.routes.js';
import { registerMenuRoutes } from './modules/menu/menu.routes.js';
import { registerOrderRoutes } from './modules/orders/orders.routes.js';
import { registerReportRoutes } from './modules/reports/reports.routes.js';
import { registerTestScreenRoutes } from './modules/test-screens/test-screens.routes.js';
import type { WhatsAppAdapter } from './modules/whatsapp/whatsapp.adapter.js';
import { hashToken } from './shared/crypto.js';
import { sanitizeUrlForLog } from './shared/logger.js';
import { buildOriginCheckHook } from './shared/origin-check.js';
import { AppError } from './shared/types.js';

export interface AppDependencies {
  logger: Logger;
  checkDatabaseReady: () => Promise<boolean>;
  prisma?: PrismaClient;
  nodeEnv?: 'development' | 'test' | 'production';
  allowedOrigins?: string[];
  trustProxy?: boolean | string | string[];
  cookieSecure?: boolean;
  authConfig?: AuthConfig;
  customerAuthConfig?: CustomerAuthConfig;
  whatsappAdapter?: WhatsAppAdapter;
  trackingTokenSecret?: string;
  enableGlobalRateLimit?: boolean;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapPrismaError(err: unknown): AppError | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; name?: unknown };
  if (typeof e.code !== 'string') return null;
  switch (e.code) {
    case 'P2002':
      return new AppError(409, 'CONFLICT', 'A record with the same unique value already exists.');
    case 'P2003':
      return new AppError(400, 'INVALID_REFERENCE', 'Referenced resource is invalid.');
    case 'P2025':
      return new AppError(404, 'NOT_FOUND', 'Resource not found.');
    case 'P2000':
    case 'P2007':
    case 'P2019':
      return new AppError(400, 'VALIDATION_ERROR', 'Invalid input value.');
    default:
      return null;
  }
}

export async function buildApp(deps: AppDependencies) {
  const app = Fastify({
    loggerInstance: deps.logger,
    trustProxy: deps.trustProxy ?? false,
    bodyLimit: 256 * 1024, // 256 KiB defensive limit against oversized JSON payloads
  });

  await app.register(fastifyCookie);
  await app.register(fastifyRateLimit, {
    global: deps.enableGlobalRateLimit ?? true,
    max: 120,
    timeWindow: '1 minute',
    // Key by session or device identity ONLY after verifying it in PostgreSQL.
    // Unverified/forged cookies or x-device-id headers always fall back to IP.
    keyGenerator: async (req) => {
      if (deps.prisma) {
        const now = new Date();
        const staffCookie = req.cookies['__Host-zip_staff'] ?? req.cookies['zip_staff'];
        if (staffCookie && staffCookie.length >= 16 && staffCookie.length <= 256) {
          try {
            const session = await deps.prisma.staffSession.findUnique({
              where: { tokenHash: hashToken(staffCookie) },
              select: {
                id: true,
                revokedAt: true,
                expiresAt: true,
                user: { select: { isActive: true } },
              },
            });
            if (session && session.revokedAt === null && session.expiresAt > now && session.user.isActive) {
              return `staff:${session.id}`;
            }
          } catch {
            // Fall through to IP bucket on DB errors.
          }
        }

        const customerCookie = req.cookies['__Host-zip_customer'] ?? req.cookies['zip_customer'];
        if (customerCookie && customerCookie.length >= 16 && customerCookie.length <= 256) {
          try {
            const session = await deps.prisma.customerSession.findUnique({
              where: { tokenHash: hashToken(customerCookie) },
              select: {
                id: true,
                revokedAt: true,
                expiresAt: true,
                customer: { select: { erasedAt: true } },
              },
            });
            if (session && session.revokedAt === null && session.expiresAt > now && session.customer.erasedAt === null) {
              return `cust:${session.id}`;
            }
          } catch {
            // Fall through to IP bucket on DB errors.
          }
        }

        const deviceHeader = req.headers['x-device-id'];
        if (typeof deviceHeader === 'string' && UUID_REGEX.test(deviceHeader)) {
          try {
            const device = await deps.prisma.device.findFirst({
              where: { id: deviceHeader, status: 'ACTIVE', revokedAt: null },
              select: { id: true },
            });
            if (device) {
              return `device:${device.id}`;
            }
          } catch {
            // Fall through to IP bucket on DB errors.
          }
        }
      }
      return `ip:${req.ip}`;
    },
  });

  const allowedOrigins = deps.allowedOrigins ?? [
    'http://127.0.0.1:3000',
    'http://localhost:3000',
  ];
  app.addHook('onRequest', buildOriginCheckHook(allowedOrigins));

  // Never leak raw URLs, tokens, or query strings in 404 logs or responses.
  app.setNotFoundHandler((req, reply) => {
    req.log.info(
      { method: req.method, url: sanitizeUrlForLog(req.url) },
      'Route not found',
    );
    return reply.code(404).send({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
        requestId: req.id,
      },
    });
  });

  // Never leak raw error messages, stacks, tokens, or query strings to clients.
  app.setErrorHandler((err, req, reply) => {
    const appErr = err instanceof AppError ? err : mapPrismaError(err);
    if (appErr) {
      req.log.info(
        { code: appErr.code, statusCode: appErr.statusCode, method: req.method, url: sanitizeUrlForLog(req.url) },
        'Handled application error',
      );
      return reply.code(appErr.statusCode).send({
        error: {
          code: appErr.code,
          message: appErr.message,
          ...(appErr.details ? { details: appErr.details } : {}),
          requestId: req.id,
        },
      });
    }

    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number' &&
      (err as { statusCode: number }).statusCode >= 400 &&
      (err as { statusCode: number }).statusCode < 600
        ? (err as { statusCode: number }).statusCode
        : 500;

    if (statusCode === 429) {
      return reply.code(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many requests. Please slow down.',
          requestId: req.id,
        },
      });
    }

    req.log.error(
      { err, method: req.method, url: sanitizeUrlForLog(req.url) },
      statusCode >= 500 ? 'Internal server error' : 'Request error',
    );

    return reply.code(statusCode).send({
      error: {
        code: statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
        message: statusCode >= 500 ? 'An unexpected error occurred.' : 'Request could not be processed.',
        requestId: req.id,
      },
    });
  });

  app.get('/health/live', async (_req, reply) => {
    return reply.code(200).send({
      data: { status: 'ok' },
    });
  });

  app.get('/health/ready', async (_req, reply) => {
    try {
      const ready = await deps.checkDatabaseReady();
      if (!ready) {
        return reply.code(503).send({
          error: {
            code: 'DATABASE_UNAVAILABLE',
            message: 'Database is not reachable.',
          },
        });
      }
      return reply.code(200).send({
        data: { status: 'ready', database: 'up' },
      });
    } catch {
      return reply.code(503).send({
        error: {
          code: 'DATABASE_UNAVAILABLE',
          message: 'Database is not reachable.',
        },
      });
    }
  });

  if (deps.prisma) {
    await registerAuthRoutes(app, {
      prisma: deps.prisma,
      authConfig: deps.authConfig ?? { sessionTtlHours: 24, resetTokenTtlMin: 30 },
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerCafeRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerMenuRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerOrderRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
      trackingTokenSecret:
        deps.trackingTokenSecret ?? 'zip-dev-only-tracking-token-secret-do-not-use-in-prod',
    });
    await registerKitchenRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerBillingRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerReportRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    await registerExpenseRoutes(app, {
      prisma: deps.prisma,
      cookieSecure: deps.cookieSecure ?? false,
    });
    if (deps.whatsappAdapter) {
      await registerCustomerRoutes(app, {
        prisma: deps.prisma,
        whatsapp: deps.whatsappAdapter,
        customerAuthConfig: deps.customerAuthConfig ?? {
          otpTtlMin: 5,
          customerSessionTtlHours: 168,
          consentNoticeVersion: '2026-12-v1',
        },
        cookieSecure: deps.cookieSecure ?? false,
      });
    }
    await registerTestScreenRoutes(app, {
      prisma: deps.prisma,
      nodeEnv: deps.nodeEnv ?? 'test',
      ...(deps.whatsappAdapter ? { whatsappAdapter: deps.whatsappAdapter } : {}),
    });
  }

  return app;
}
