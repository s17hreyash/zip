import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  /phone/i,
  /^otp$/i,
  /otphash|otp_hash/i,
  /^pin$/i,
  /offlinepin|offline_pin|pinhash|pin_hash/i,
  /password/i,
  /token/i,
  /upireference|upi_reference/i,
  /authorization/i,
  /cookie/i,
  /secret/i,
  /database_?url/i,
];

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

export function sanitizeUrlForLog(rawUrl: string): string {
  // Always strip query string and fragment first.
  const withoutQuery = rawUrl.split('?')[0]?.split('#')[0] ?? rawUrl;

  return withoutQuery
    // /public/orders/:trackingToken(/...)
    .replace(/(\/public\/orders\/)[^/]+/gi, `$1${REDACTED}`)
    // /public/receipts/:receiptQrToken(/...)
    .replace(/(\/public\/receipts\/)[^/]+/gi, `$1${REDACTED}`)
    // /public/:cafeSlug/tables/:qrToken(/...)
    .replace(/(\/public\/[^/]+\/tables\/)[^/]+/gi, `$1${REDACTED}`)
    // /auth/staff/password-reset/:resetToken (excluding /confirm)
    .replace(/(\/auth\/staff\/password-reset\/)(?!confirm(?:\/|$))[^/]+/gi, `$1${REDACTED}`)
    // /staff/password-reset/:resetToken
    .replace(/(\/staff\/password-reset\/)[^/]+/gi, `$1${REDACTED}`);
}

function serializeReqForLog(req: unknown): unknown {
  if (!req || typeof req !== 'object') return req;
  const r = req as {
    method?: string;
    url?: string;
    host?: string;
    hostname?: string;
    remoteAddress?: string;
    ip?: string;
  };
  return {
    method: r.method,
    url: typeof r.url === 'string' ? sanitizeUrlForLog(r.url) : r.url,
    host: r.host ?? r.hostname,
    remoteAddress: r.remoteAddress ?? r.ip,
  };
}

function serializeResForLog(res: unknown): unknown {
  if (!res || typeof res !== 'object') return res;
  const r = res as { statusCode?: number };
  return {
    statusCode: r.statusCode,
  };
}

export function sanitizeForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return {
      type: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLog(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) {
      out[k] = REDACTED;
    } else if (k === 'req') {
      out[k] = serializeReqForLog(v);
    } else if (k === 'res') {
      out[k] = serializeResForLog(v);
    } else if (k === 'url' && typeof v === 'string') {
      out[k] = sanitizeUrlForLog(v);
    } else {
      out[k] = sanitizeForLog(v, seen);
    }
  }
  return out;
}

export function createLogger(
  level: LoggerOptions['level'] = 'info',
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level,
    formatters: {
      log(obj) {
        return sanitizeForLog(obj) as Record<string, unknown>;
      },
    },
    serializers: {
      req: serializeReqForLog,
      res: serializeResForLog,
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
