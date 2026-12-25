import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .refine(
      (val) => val.startsWith('postgresql://') || val.startsWith('postgres://'),
      'DATABASE_URL must be a valid postgresql:// URL',
    ),
  ALLOWED_ORIGINS: z
    .string()
    .default('http://127.0.0.1:3000,http://localhost:3000'),
  TRUST_PROXY: z.string().default('false'),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  RESET_TOKEN_TTL_MIN: z.coerce.number().int().min(5).max(120).default(30),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional(),
  WHATSAPP_PROVIDER: z.enum(['mock']).optional(),
  OTP_TTL_MIN: z.coerce.number().int().min(1).max(15).default(5),
  OTP_DAILY_MAX_PER_PHONE_GLOBAL: z.coerce.number().int().min(1).max(100).default(10),
  OTP_DAILY_MAX_PER_CAFE: z.coerce.number().int().min(1).max(10000).default(500),
  CUSTOMER_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  CONSENT_NOTICE_VERSION: z.string().trim().min(1).max(40).default('2026-12-v1'),
  TRACKING_TOKEN_SECRET: z.string().min(32).optional(),
});

export interface AppEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  HOST: string;
  PORT: number;
  LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  DATABASE_URL: string;
  ALLOWED_ORIGINS: string[];
  TRUST_PROXY: boolean | string | string[];
  SESSION_TTL_HOURS: number;
  RESET_TOKEN_TTL_MIN: number;
  COOKIE_SECURE: boolean;
  WHATSAPP_PROVIDER: 'mock';
  OTP_TTL_MIN: number;
  OTP_DAILY_MAX_PER_PHONE_GLOBAL: number;
  OTP_DAILY_MAX_PER_CAFE: number;
  CUSTOMER_SESSION_TTL_HOURS: number;
  CONSENT_NOTICE_VERSION: string;
  TRACKING_TOKEN_SECRET: string;
}

function parseTrustProxy(raw: string): boolean | string | string[] {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'false') return false;
  if (trimmed === 'true') return true;
  if (trimmed.includes(',')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return trimmed;
}

export function parseEnv(rawEnv: Record<string, string | undefined>): AppEnv {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const data = result.data;
  const whatsappProvider = data.WHATSAPP_PROVIDER ?? (data.NODE_ENV === 'production' ? undefined : 'mock');
  if (data.NODE_ENV === 'production' && (!whatsappProvider || whatsappProvider === 'mock')) {
    throw new Error(
      'Invalid environment configuration: WHATSAPP_PROVIDER cannot be "mock" (or unset) in production.',
    );
  }
  if (!whatsappProvider) {
    throw new Error('Invalid environment configuration: WHATSAPP_PROVIDER is required.');
  }
  const trackingTokenSecret =
    data.TRACKING_TOKEN_SECRET ??
    (data.NODE_ENV === 'production'
      ? undefined
      : 'zip-dev-only-tracking-token-secret-do-not-use-in-prod');
  if (!trackingTokenSecret) {
    throw new Error(
      'Invalid environment configuration: TRACKING_TOKEN_SECRET (min 32 chars) is required in production.',
    );
  }
  const allowedOrigins = data.ALLOWED_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const cookieSecure =
    data.COOKIE_SECURE !== undefined
      ? data.COOKIE_SECURE === 'true'
      : data.NODE_ENV === 'production';

  return {
    NODE_ENV: data.NODE_ENV,
    HOST: data.HOST,
    PORT: data.PORT,
    LOG_LEVEL: data.LOG_LEVEL,
    DATABASE_URL: data.DATABASE_URL,
    ALLOWED_ORIGINS: allowedOrigins,
    TRUST_PROXY: parseTrustProxy(data.TRUST_PROXY),
    SESSION_TTL_HOURS: data.SESSION_TTL_HOURS,
    RESET_TOKEN_TTL_MIN: data.RESET_TOKEN_TTL_MIN,
    COOKIE_SECURE: cookieSecure,
    WHATSAPP_PROVIDER: whatsappProvider,
    OTP_TTL_MIN: data.OTP_TTL_MIN,
    OTP_DAILY_MAX_PER_PHONE_GLOBAL: data.OTP_DAILY_MAX_PER_PHONE_GLOBAL,
    OTP_DAILY_MAX_PER_CAFE: data.OTP_DAILY_MAX_PER_CAFE,
    CUSTOMER_SESSION_TTL_HOURS: data.CUSTOMER_SESSION_TTL_HOURS,
    CONSENT_NOTICE_VERSION: data.CONSENT_NOTICE_VERSION,
    TRACKING_TOKEN_SECRET: trackingTokenSecret,
  };
}

export function loadDotEnvIfPresent(filePath = '.env'): void {
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(filePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
  }
}
