import fastifyCookie from '@fastify/cookie';
import fastifyRateLimit from '@fastify/rate-limit';
import type { PrismaClient } from '@prisma/client';
import Fastify from 'fastify';
import type { Logger } from 'pino';
import { registerAuthRoutes } from './modules/auth/auth.routes.js';
import type { AuthConfig } from './modules/auth/auth.service.js';
import { registerCafeRoutes } from './modules/cafes/cafes.routes.js';
import { registerMenuRoutes } from './modules/menu/menu.routes.js';
import { hashToken } from './shared/crypto.js';
import { sanitizeUrlForLog } from './shared/logger.js';
import { buildOriginCheckHook } from './shared/origin-check.js';
import { AppError } from './shared/types.js';

export interface AppDependencies {
  logger: Logger;
  checkDatabaseReady: () => Promise<boolean>;
  prisma?: PrismaClient;
  allowedOrigins?: string[];
  trustProxy?: boolean | string | string[];
  cookieSecure?: boolean;
  authConfig?: AuthConfig;
  enableGlobalRateLimit?: boolean;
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
    // Signed-in traffic is keyed by session token hash or device ID, never shared cafe Wi-Fi IP.
    keyGenerator: (req) => {
      const staffCookie = req.cookies['__Host-zip_staff'] ?? req.cookies['zip_staff'];
      if (staffCookie) {
        return `staff:${hashToken(staffCookie).slice(0, 16)}`;
      }
      const customerCookie = req.cookies['__Host-zip_customer'] ?? req.cookies['zip_customer'];
      if (customerCookie) {
        return `cust:${hashToken(customerCookie).slice(0, 16)}`;
      }
      const deviceHeader = req.headers['x-device-id'];
      if (typeof deviceHeader === 'string' && deviceHeader.length > 0 && deviceHeader.length <= 64) {
        return `device:${deviceHeader}`;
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
    if (err instanceof AppError) {
      req.log.info(
        { code: err.code, statusCode: err.statusCode, method: req.method, url: sanitizeUrlForLog(req.url) },
        'Handled application error',
      );
      return reply.code(err.statusCode).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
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
  }

  return app;
}
