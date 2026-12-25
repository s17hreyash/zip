import Fastify from 'fastify';
import type { Logger } from 'pino';
import { sanitizeUrlForLog } from './shared/logger.js';

export interface AppDependencies {
  logger: Logger;
  checkDatabaseReady: () => Promise<boolean>;
}

export function buildApp(deps: AppDependencies) {
  const app = Fastify({
    loggerInstance: deps.logger,
  });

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
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number' &&
      (err as { statusCode: number }).statusCode >= 400 &&
      (err as { statusCode: number }).statusCode < 600
        ? (err as { statusCode: number }).statusCode
        : 500;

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

  return app;
}
