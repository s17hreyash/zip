import { readFile } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z } from 'zod';
import { normalizePhone } from '../../shared/phone.js';
import { AppError } from '../../shared/types.js';
import { MockWhatsAppAdapter, type WhatsAppAdapter } from '../whatsapp/whatsapp.adapter.js';

const TEST_SCREENS_DIR = path.resolve(process.cwd(), 'public', 'test-screens');

const STATIC_ASSETS: Record<string, { file: string; contentType: string }> = {
  '/test': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/test/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/test/customer': { file: 'customer.html', contentType: 'text/html; charset=utf-8' },
  '/test/kitchen': { file: 'kitchen.html', contentType: 'text/html; charset=utf-8' },
  '/test/counter': { file: 'counter.html', contentType: 'text/html; charset=utf-8' },
  '/test/dashboard': { file: 'dashboard.html', contentType: 'text/html; charset=utf-8' },
  '/test/expenses': { file: 'expenses.html', contentType: 'text/html; charset=utf-8' },
  '/test/setup': { file: 'setup.html', contentType: 'text/html; charset=utf-8' },
  '/test/print': { file: 'print.html', contentType: 'text/html; charset=utf-8' },
  '/test/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/test/print-58.css': { file: 'print-58.css', contentType: 'text/css; charset=utf-8' },
  '/test/print-80.css': { file: 'print-80.css', contentType: 'text/css; charset=utf-8' },
  '/test/common.js': { file: 'common.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/customer.js': { file: 'customer.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/kitchen.js': { file: 'kitchen.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/counter.js': { file: 'counter.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/dashboard.js': { file: 'dashboard.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/expenses.js': { file: 'expenses.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/setup.js': { file: 'setup.js', contentType: 'application/javascript; charset=utf-8' },
  '/test/print.js': { file: 'print.js', contentType: 'application/javascript; charset=utf-8' },
};

/**
 * Registers M7 plain unstyled test screens AND the dev-only mock OTP viewer.
 * HARD SECURITY GUARD: NEVER mounted in production!
 */
export async function registerTestScreenRoutes(
  app: FastifyInstance<Server, IncomingMessage, ServerResponse, Logger>,
  deps: {
    prisma: PrismaClient;
    nodeEnv: 'development' | 'test' | 'production';
    whatsappAdapter?: WhatsAppAdapter;
  },
) {
  if (deps.nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
    return;
  }

  for (const [routePath, asset] of Object.entries(STATIC_ASSETS)) {
    app.get(routePath, async (_req, reply) => {
      const content = await readFile(path.join(TEST_SCREENS_DIR, asset.file), 'utf8');
      reply.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:;",
      );
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('Cache-Control', 'no-store');
      return reply.type(asset.contentType).code(200).send(content);
    });
  }

  // Strictly dev/test-only endpoint for viewing the mock WhatsApp verification code.
  // Impossible to mount or use in production or with a real WhatsApp provider.
  if (deps.whatsappAdapter instanceof MockWhatsAppAdapter) {
    const mockAdapter = deps.whatsappAdapter;
    app.get('/api/v1/dev/last-otp', async (req, reply) => {
      if (deps.nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
        throw new AppError(404, 'NOT_FOUND', 'Route not found.');
      }
      const query = z
        .object({
          cafeSlug: z.string().trim().min(1).max(60),
          phone: z.string().trim().min(10).max(20),
        })
        .safeParse(req.query);
      if (!query.success) {
        throw new AppError(400, 'VALIDATION_ERROR', 'cafeSlug and phone are required.');
      }

      const cafe = await deps.prisma.cafe.findUnique({
        where: { slug: query.data.cafeSlug },
        select: { id: true },
      });
      if (!cafe) {
        throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
      }

      const normalized = normalizePhone(query.data.phone);
      const otpCode = mockAdapter.getLatestOtpForDev(cafe.id, normalized);
      if (!otpCode) {
        throw new AppError(404, 'NOT_FOUND', 'No active verification code found for this phone.');
      }

      return reply.code(200).send({
        data: { otpCode, devOnly: true },
        meta: { requestId: req.id },
      });
    });
  }
}
