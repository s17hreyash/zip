import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export const REDACT_PATHS = [
  'phone',
  '*.phone',
  'phoneNormalized',
  '*.phoneNormalized',
  'recipientPhone',
  '*.recipientPhone',
  'otp',
  '*.otp',
  'pin',
  '*.pin',
  'password',
  '*.password',
  'passwordHash',
  '*.passwordHash',
  'offlinePinHash',
  '*.offlinePinHash',
  'token',
  '*.token',
  'tokenHash',
  '*.tokenHash',
  'trackingToken',
  '*.trackingToken',
  'receiptQrToken',
  '*.receiptQrToken',
  'upiReference',
  '*.upiReference',
  'authorization',
  '*.authorization',
  'req.headers.authorization',
  'req.headers.cookie',
  'cookie',
  '*.cookie',
  'databaseUrl',
  '*.databaseUrl',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
];

export function createLogger(
  level: LoggerOptions['level'] = 'info',
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
