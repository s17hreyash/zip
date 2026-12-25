import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../../shared/types.js';
import { buildRequireStaffAuth } from '../auth/middleware.js';
import { hasEffectivePermission } from '../auth/rbac.js';
import {
  fetchKitchenEventsSince,
  getKitchenSnapshot,
  recordDeviceHeartbeat,
} from './kitchen.service.js';

const heartbeatSchema = z
  .object({
    lastMenuVersionSynced: z.number().int().min(0).optional(),
    persistentStorageGranted: z.boolean().optional(),
  })
  .strict()
  .optional();

function parseEventId(raw: unknown): bigint {
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return 0n;
}

export async function registerKitchenRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: { prisma: PrismaClient; cookieSecure: boolean },
) {
  const requireStaffAuth = buildRequireStaffAuth(deps.prisma, deps.cookieSecure);

  // Device heartbeat (drives cafe ONLINE / OFFLINE pause per BR-19)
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

  // Kitchen queue snapshot (active NOT_YET, PREPARING "Make now", READY, pending)
  app.get(
    '/api/v1/staff/kitchen/snapshot',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const canSeePhone = hasEffectivePermission(req.staffAuth!, 'customers.phone.read');
      const data = await getKitchenSnapshot(deps.prisma, req.staffAuth!, canSeePhone);
      return reply.code(200).send({ data, meta: { requestId: req.id } });
    },
  );

  // Kitchen live SSE stream with Last-Event-ID catch-up (zero missed/duplicate events)
  app.get(
    '/api/v1/staff/kitchen/stream',
    { preHandler: [requireStaffAuth] },
    async (req, reply) => {
      const cafeId = req.staffAuth!.activeCafeId;
      const queryObj = req.query as { lastEventId?: unknown; once?: unknown } | undefined;
      const headerLastId = req.headers['last-event-id'];
      let cursor =
        headerLastId !== undefined ? parseEventId(headerLastId) : parseEventId(queryObj?.lastEventId);

      // Catch-up mode (?once=1) cleanly flushes missed events & closes (also great for deterministic tests).
      const onceOnly = queryObj?.once === '1' || queryObj?.once === 'true';

      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvents = async () => {
        const events = await fetchKitchenEventsSince(deps.prisma, cafeId, cursor);
        for (const ev of events) {
          cursor = BigInt(ev.id);
          reply.raw.write(`id: ${ev.id}\nevent: order_status\ndata: ${JSON.stringify(ev)}\n\n`);
        }
      };

      await writeEvents();
      if (onceOnly) {
        reply.raw.end();
        return reply;
      }

      let closed = false;
      let polling = false;
      const pollTimer = setInterval(async () => {
        if (closed || polling) return;
        polling = true;
        try {
          await writeEvents();
        } catch {
          // Ignore transient polling errors; client reconnects with Last-Event-ID.
        } finally {
          polling = false;
        }
      }, 1000);
      pollTimer.unref();

      const keepAlive = setInterval(() => {
        if (!closed) {
          reply.raw.write(': keepalive\n\n');
        }
      }, 15_000);
      keepAlive.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(pollTimer);
        clearInterval(keepAlive);
      };

      req.raw.on('close', cleanup);
      req.raw.on('end', cleanup);
      return reply;
    },
  );
}
