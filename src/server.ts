import { buildApp } from './app.js';
import { runCafeOfflineSweep } from './modules/kitchen/kitchen.service.js';
import {
  runOrderAckExpiry,
  runPreArrivalAutoPromote,
  runTableSessionAutoClose,
  runUnacceptedOrderExpiry,
} from './modules/orders/orders.service.js';
import { createWhatsAppAdapter } from './modules/whatsapp/whatsapp.adapter.js';
import { createPrismaClient } from './shared/db.js';
import { loadDotEnvIfPresent, parseEnv } from './shared/env.js';
import { createLogger } from './shared/logger.js';

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const env = parseEnv(process.env);
  const logger = createLogger(env.LOG_LEVEL);
  const prisma = createPrismaClient(env.DATABASE_URL);
  const whatsappAdapter = createWhatsAppAdapter({
    provider: env.WHATSAPP_PROVIDER,
    nodeEnv: env.NODE_ENV,
  });

  const app = await buildApp({
    logger,
    prisma,
    nodeEnv: env.NODE_ENV,
    allowedOrigins: env.ALLOWED_ORIGINS,
    trustProxy: env.TRUST_PROXY,
    cookieSecure: env.COOKIE_SECURE,
    authConfig: {
      sessionTtlHours: env.SESSION_TTL_HOURS,
      resetTokenTtlMin: env.RESET_TOKEN_TTL_MIN,
    },
    customerAuthConfig: {
      otpTtlMin: env.OTP_TTL_MIN,
      otpDailyMaxPerPhoneGlobal: env.OTP_DAILY_MAX_PER_PHONE_GLOBAL,
      otpDailyMaxPerCafe: env.OTP_DAILY_MAX_PER_CAFE,
      customerSessionTtlHours: env.CUSTOMER_SESSION_TTL_HOURS,
      consentNoticeVersion: env.CONSENT_NOTICE_VERSION,
    },
    whatsappAdapter,
    trackingTokenSecret: env.TRACKING_TOKEN_SECRET,
    checkDatabaseReady: async () => {
      await prisma.$queryRaw`SELECT 1`;
      return true;
    },
  });

  // Durable 15s background tickers for 60s ACK expiry and automatic table session closure.
  let tickerRunning = false;
  const orderTicker = setInterval(async () => {
    if (tickerRunning) return;
    tickerRunning = true;
    try {
      await runOrderAckExpiry(prisma);
      await runUnacceptedOrderExpiry(prisma);
      await runPreArrivalAutoPromote(prisma);
      await runCafeOfflineSweep(prisma);
      await runTableSessionAutoClose(prisma);
    } catch (err) {
      logger.error({ err }, 'Order maintenance ticker error');
    } finally {
      tickerRunning = false;
    }
  }, 15_000);
  orderTicker.unref();

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down server');
    clearInterval(orderTicker);
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: env.HOST, port: env.PORT });
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
