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
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  RESET_TOKEN_TTL_MIN: z.coerce.number().int().min(5).max(120).default(30),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional(),
});

export interface AppEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  HOST: string;
  PORT: number;
  LOG_LEVEL: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  DATABASE_URL: string;
  ALLOWED_ORIGINS: string[];
  SESSION_TTL_HOURS: number;
  RESET_TOKEN_TTL_MIN: number;
  COOKIE_SECURE: boolean;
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
    SESSION_TTL_HOURS: data.SESSION_TTL_HOURS,
    RESET_TOKEN_TTL_MIN: data.RESET_TOKEN_TTL_MIN,
    COOKIE_SECURE: cookieSecure,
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
