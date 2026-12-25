import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { authenticateStaffToken } from '../auth/auth.service.js';
import { buildRequireStaffAuth, getStaffCookieName } from '../auth/middleware.js';
import { hasEffectivePermission } from '../auth/rbac.js';
import {
  fetchKitchenEventsSince,
  getKitchenSnapshot,
  parseKitchenCursor,
  recordDeviceHeartbeat,
} from './kitchen.service.js';

const heartbeatSchema = z
  .object({
    lastMenuVersionSynced: z.number().int().min(0).optional(),
    persistentStorageGranted: z.boolean().optional(),
  })
  .strict()
  .optional();

export async function registerKitchenRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);
  const staffCookieName = getStaffCookieName(deps.cookieSecure);
  const openStreams = new Set<() => void>();

  // Close every active SSE stream BEFORE Fastify's server.close() waits for open connections.
  app.addHook('preClose', async () => {
    for (const closeFn of [...openStreams]) {
      closeFn();
    }
  });
  app.addHook('onClose', async () => {
    for (const closeFn of [...openStreams]) {
      closeFn();
    }
  });

  app.post(
    '/api/v1/staff/devices/:deviceId/heartbeat',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const params = z.object({ deviceId: z.string().uuid() }).safeParse(req.params);
      const body = heartbeatSchema.safeParse(req.body);
      if (!params.success || !body.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'Invalid heartbeat payload.');
      }
      const data = await recordDeviceHeartbeat(deps.prisma, req.staffAuth!, params.data.deviceId, {
        lastMenuVersionSynced: body.data?.lastMenuVersionSynced,
        persistentStorageGranted: body.data?.persistentStorageGranted,
      });
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.get(
    '/api/v1/staff/kitchen/snapshot',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const canSeePhone = hasEffectivePermission(req.staffAuth!, 'customers.phone.read');
      const data = await getKitchenSnapshot(deps.prisma, req.staffAuth!, canSeePhone);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  app.get(
    '/api/v1/staff/kitchen/stream',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const cafeId = req.staffAuth!.activeCafeId;
      const rawStaffCookie = req.cookies[staffCookieName] ?? '';
      const queryObj = req.query as { lastEventId?: unknown; once?: unknown } | undefined;
      const headerLastId = req.headers['last-event-id'];
      let cursor = parseKitchenCursor(headerLastId !== undefined ? headerLastId : queryObj?.lastEventId);
      const onceOnly = queryObj?.once === '1' || queryObj?.once === 'true';

      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      reply.raw.flushHeaders();

      let closed = false;
      let polling = false;
      let pollTimer: NodeJS.Timeout | undefined;
      let keepAlive: NodeJS.Timeout | undefined;

      const closeStream = (forceDestroy = false) => {
        if (closed) return;
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (keepAlive) clearInterval(keepAlive);
        openStreams.delete(forceClose);
        try {
          if (forceDestroy) {
            reply.raw.end();
            reply.raw.destroy();
          } else {
            reply.raw.end();
          }
        } catch {
          // Socket may already be closed.
        }
      };
      const forceClose = () => closeStream(true);

      // Register BEFORE any async DB work so app.close() / preClose ALWAYS catches in-flight streams.
      openStreams.add(forceClose);
      reply.raw.on('close', () => closeStream(false));

      const writeEvents = async () => {
        if (closed) return;
        const batch = await fetchKitchenEventsSince(deps.prisma, cafeId, cursor);
        if (closed) return;
        cursor = batch.nextCursor;
        for (const ev of batch.events) {
          if (closed) return;
          reply.raw.write(
            `id: ${batch.cursorHeader}\nevent: order_status\ndata: ${JSON.stringify(ev)}\n\n`,
          );
        }
      };

      await writeEvents();
      if (closed || onceOnly) {
        closeStream(false);
        return;
      }

      pollTimer = setInterval(async () => {
        if (closed || polling) return;
        polling = true;
        try {
          // Re-verify session on every tick: close immediately if revoked, expired, deactivated, or switched cafe!
          const freshAuth = await authenticateStaffToken(deps.prisma, rawStaffCookie);
          if (!freshAuth || freshAuth.invitationsOnly || freshAuth.activeCafeId !== cafeId) {
            closeStream(true);
            return;
          }
          await writeEvents();
        } catch {
          // Ignore transient polling errors; client reconnects with Last-Event-ID.
        } finally {
          polling = false;
        }
      }, 1000);
      pollTimer.unref();

      keepAlive = setInterval(() => {
        if (!closed) {
          reply.raw.write(': keepalive\n\n');
        }
      }, 15_000);
      keepAlive.unref();
      return;
    },
  );
}
