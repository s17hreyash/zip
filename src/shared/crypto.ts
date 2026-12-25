import { createHash, createHmac, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';

// Argon2id parameters aligned with OWASP recommendations for interactive logins.
const ARGON2_OPTIONS = {
  algorithm: 2 as const, // Argon2id
  memoryCost: 19456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
};

let dummyHashPromise: Promise<string> | undefined;

export async function hashPassword(plainPassword: string): Promise<string> {
  return hash(plainPassword, ARGON2_OPTIONS);
}

export async function verifyPassword(
  storedHash: string,
  plainPassword: string,
): Promise<boolean> {
  try {
    return await verify(storedHash, plainPassword, ARGON2_OPTIONS);
  } catch {
    return false;
  }
}

export async function runDummyPasswordCheck(plainPassword: string): Promise<void> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword('dummy-constant-time-placeholder-value');
  }
  const dummyHash = await dummyHashPromise;
  await verifyPassword(dummyHash, plainPassword);
}

export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Deterministically derives an opaque tracking token using HMAC-SHA256 so an
 * idempotent order retry returns the exact same working token WITHOUT storing
 * raw tokens in PostgreSQL (only SHA-256 hash is persisted in tracking_token_hash).
 */
export function deriveTrackingToken(secret: string, cafeId: string, idempotencyKey: string): string {
  return createHmac('sha256', secret)
    .update(`zip-order-track:${cafeId}:${idempotencyKey}`, 'utf8')
    .digest('base64url');
}
