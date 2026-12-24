import Fastify from 'fastify';
import type { Logger } from 'pino';

export interface AppDependencies {
  logger: Logger;
  checkDatabaseReady: () => Promise<boolean>;
}

export function buildApp(deps: AppDependencies) {
  const app = Fastify({
    loggerInstance: deps.logger,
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
