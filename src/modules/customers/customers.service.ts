import { randomInt } from 'node:crypto';
import type { ConsentPurpose, PrismaClient } from '@prisma/client';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../../shared/crypto.js';
import { normalizePhone } from '../../shared/phone.js';
import { AppError, type CustomerAuthContext } from '../../shared/types.js';
import type { WhatsAppAdapter } from '../whatsapp/whatsapp.adapter.js';

export const MAX_OTP_ATTEMPTS = 5;

export interface CustomerAuthConfig {
  otpTtlMin: number;
  customerSessionTtlHours: number;
  consentNoticeVersion: string;
  otpRequestMaxPerIp?: number;
  otpRequestMaxPerPhone?: number;
  otpVerifyMaxPerIp?: number;
  otpVerifyMaxPerPhone?: number;
  /** DB-backed rolling 24h cap per phone across ALL cafes (survives restarts). */
  otpDailyMaxPerPhoneGlobal?: number;
  /** DB-backed rolling 24h cap per cafe (survives restarts). */
  otpDailyMaxPerCafe?: number;
}

function generateSixDigitOtp(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/**
 * Generates a 6-digit CSPRNG OTP, stores ONLY its Argon2id hash in
 * whatsapp_otp_challenges, enforces DB-backed rolling 24h caps (per phone
 * across all cafes AND per cafe), and dispatches ephemerally via the WhatsApp adapter.
 *
 * SECURITY:
 * - Raw OTP is NEVER stored in whatsapp_otp_challenges, notification_outbox, or logs.
 * - Raw phone numbers are NEVER logged.
 */
export async function requestCustomerOtp(
  prisma: PrismaClient,
  whatsapp: WhatsAppAdapter,
  config: CustomerAuthConfig,
  input: { cafeSlug: string; phone: string },
): Promise<{ challengeIssued: true; expiresAt: string; ttlMin: number; phoneNormalized: string }> {
  const cafe = await prisma.cafe.findUnique({
    where: { slug: input.cafeSlug },
    select: { id: true, name: true },
  });
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
  }

  const phoneNormalized = normalizePhone(input.phone);
  const otpCode = generateSixDigitOtp();
  const otpHash = await hashPassword(otpCode);
  const now = new Date();
  const dayStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const expiresAt = new Date(now.getTime() + config.otpTtlMin * 60 * 1000);
  const dailyMaxPerPhoneGlobal = config.otpDailyMaxPerPhoneGlobal ?? 10;
  const dailyMaxPerCafe = config.otpDailyMaxPerCafe ?? 500;

  const challenge = await prisma.$transaction(async (tx) => {
    // Serialize concurrent requests for the same phone and same cafe so daily caps cannot race.
    const phoneLockHex = hashToken(`otp_phone:${phoneNormalized}`).slice(0, 15);
    const cafeLockHex = hashToken(`otp_cafe:${cafe.id}`).slice(0, 15);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt('0x' + phoneLockHex)})`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${BigInt('0x' + cafeLockHex)})`;

    const [globalPhoneCount, cafeCount] = await Promise.all([
      tx.whatsappOtpChallenge.count({
        where: { phoneNormalized, createdAt: { gte: dayStart } },
      }),
      tx.whatsappOtpChallenge.count({
        where: { cafeId: cafe.id, createdAt: { gte: dayStart } },
      }),
    ]);

    if (globalPhoneCount >= dailyMaxPerPhoneGlobal) {
      throw new AppError(
        429,
        'OTP_DAILY_LIMIT_EXCEEDED',
        'Daily verification code limit reached for this number. Please try again tomorrow.',
      );
    }
    if (cafeCount >= dailyMaxPerCafe) {
      throw new AppError(
        429,
        'OTP_DAILY_LIMIT_EXCEEDED',
        'Daily verification code limit reached for this cafe. Please order at the counter.',
      );
    }

    // Invalidate any prior unconsumed challenge for this (cafe, phone).
    await tx.whatsappOtpChallenge.updateMany({
      where: {
        cafeId: cafe.id,
        phoneNormalized,
        consumedAt: null,
      },
      data: { consumedAt: now },
    });

    return tx.whatsappOtpChallenge.create({
      data: {
        cafeId: cafe.id,
        phoneNormalized,
        otpHash,
        attempts: 0,
        expiresAt,
      },
      select: { id: true, expiresAt: true },
    });
  });

  try {
    await whatsapp.sendOtp({
      cafeId: cafe.id,
      cafeName: cafe.name,
      phoneNormalized,
      otpCode,
      ttlMin: config.otpTtlMin,
    });
  } catch {
    // Mark unusable if delivery failed and direct customer to counter.
    await prisma.whatsappOtpChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    throw new AppError(
      503,
      'WHATSAPP_UNAVAILABLE',
      'Unable to send verification code right now. Please order at the counter.',
    );
  }

  return {
    challengeIssued: true,
    expiresAt: challenge.expiresAt.toISOString(),
    ttlMin: config.otpTtlMin,
    phoneNormalized,
  };
}

/**
 * Verifies a customer OTP atomically (row-locked against parallel guessing),
 * enforces the 5-attempt cap (6th attempt always blocked with 429), creates/links
 * a per-cafe isolated customer record, sets a separate customer session, and
 * records unbundled consent logs (marketing ALWAYS optional & false by default).
 */
export async function verifyCustomerOtp(
  prisma: PrismaClient,
  config: CustomerAuthConfig,
  input: {
    cafeSlug: string;
    phone: string;
    otp: string;
    displayName?: string;
    transactionalConsent?: boolean;
    marketingOptIn?: boolean;
  },
) {
  const cafe = await prisma.cafe.findUnique({
    where: { slug: input.cafeSlug },
    select: { id: true, slug: true, name: true },
  });
  if (!cafe) {
    throw new AppError(404, 'NOT_FOUND', 'Cafe not found.');
  }

  const phoneNormalized = normalizePhone(input.phone);
  const now = new Date();

  const verificationOutcome = await prisma.$transaction(async (tx) => {
    // Find latest unconsumed challenge for (cafe, phone) and lock it FOR UPDATE.
    const latestRows = await tx.$queryRaw<
      Array<{
        id: string;
        otp_hash: string;
        attempts: number;
        expires_at: Date;
        consumed_at: Date | null;
      }>
    >`
      SELECT id, otp_hash, attempts, expires_at, consumed_at
      FROM whatsapp_otp_challenges
      WHERE cafe_id = ${cafe.id}::uuid
        AND phone_normalized = ${phoneNormalized}
        AND consumed_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
      FOR UPDATE
    `;

    const challenge = latestRows[0];
    if (!challenge || challenge.expires_at <= now) {
      return { ok: false as const, error: new AppError(400, 'INVALID_OTP', 'Verification code is invalid or expired.') };
    }

    // Check attempt cap BEFORE password check so a valid code cannot succeed after exhaustion.
    if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
      return {
        ok: false as const,
        error: new AppError(429, 'OTP_MAX_ATTEMPTS', 'Too many incorrect attempts. Please request a new code.'),
      };
    }

    const valid = await verifyPassword(challenge.otp_hash, input.otp);
    if (!valid) {
      const nextAttempts = challenge.attempts + 1;
      await tx.whatsappOtpChallenge.update({
        where: { id: challenge.id },
        data: { attempts: nextAttempts },
      });
      return { ok: false as const, error: new AppError(400, 'INVALID_OTP', 'Verification code is invalid or expired.') };
    }

    // Valid OTP — consume atomically so it can never be reused.
    await tx.whatsappOtpChallenge.update({
      where: { id: challenge.id },
      data: { consumedAt: now },
    });

    // Strict per-cafe customer isolation: NEVER match across cafes!
    let customer = await tx.customer.findFirst({
      where: {
        cafeId: cafe.id,
        phoneNormalized,
        erasedAt: null,
        phoneVerificationStatus: { not: 'ANONYMIZED' },
      },
      orderBy: { createdAt: 'asc' },
    });

    let isNewCustomer = false;
    if (!customer) {
      isNewCustomer = true;
      customer = await tx.customer.create({
        data: {
          cafeId: cafe.id,
          phoneNormalized,
          displayName: input.displayName?.trim() || null,
          phoneVerificationStatus: 'VERIFIED_WHATSAPP',
          firstVerifiedAt: now,
        },
      });
    } else if (
      customer.phoneVerificationStatus !== 'VERIFIED_WHATSAPP' ||
      (input.displayName && !customer.displayName)
    ) {
      customer = await tx.customer.update({
        where: { id: customer.id },
        data: {
          phoneVerificationStatus: 'VERIFIED_WHATSAPP',
          firstVerifiedAt: customer.firstVerifiedAt ?? now,
          ...(input.displayName && !customer.displayName
            ? { displayName: input.displayName.trim() }
            : {}),
        },
      });
    }

    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(now.getTime() + config.customerSessionTtlHours * 3600 * 1000);

    await tx.customerSession.create({
      data: {
        cafeId: cafe.id,
        customerId: customer.id,
        tokenHash,
        expiresAt,
      },
    });

    // Record unbundled consents: transactional is separate from optional marketing (default FALSE).
    await tx.consentLog.create({
      data: {
        cafeId: cafe.id,
        customerId: customer.id,
        purpose: 'TRANSACTIONAL_WHATSAPP',
        granted: input.transactionalConsent ?? true,
        noticeVersion: config.consentNoticeVersion,
        source: 'otp_verify',
      },
    });

    // Record explicit marketing consent ONLY as requested; default strictly FALSE for new customers.
    if (input.marketingOptIn !== undefined) {
      await tx.consentLog.create({
        data: {
          cafeId: cafe.id,
          customerId: customer.id,
          purpose: 'MARKETING_OPT_IN',
          granted: input.marketingOptIn,
          noticeVersion: config.consentNoticeVersion,
          source: 'otp_verify',
        },
      });
    } else if (isNewCustomer) {
      await tx.consentLog.create({
        data: {
          cafeId: cafe.id,
          customerId: customer.id,
          purpose: 'MARKETING_OPT_IN',
          granted: false,
          noticeVersion: config.consentNoticeVersion,
          source: 'otp_verify_default',
        },
      });
    }

    const consents = await getLatestConsentMap(tx, cafe.id, customer.id);

    return {
      ok: true as const,
      rawToken,
      expiresAt,
      customer: {
        id: customer.id,
        cafeId: customer.cafeId,
        displayName: customer.displayName,
        phoneVerificationStatus: customer.phoneVerificationStatus,
      },
      cafe: {
        slug: cafe.slug,
        name: cafe.name,
      },
      consents,
    };
  });

  // Throw outside transaction so failed attempt increments commit durably!
  if (!verificationOutcome.ok) {
    throw verificationOutcome.error;
  }

  return verificationOutcome;
}

export async function authenticateCustomerToken(
  prisma: PrismaClient,
  rawToken: string,
): Promise<CustomerAuthContext | null> {
  if (!rawToken) return null;
  const session = await prisma.customerSession.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    include: {
      customer: {
        select: {
          id: true,
          cafeId: true,
          phoneNormalized: true,
          displayName: true,
          phoneVerificationStatus: true,
          erasedAt: true,
        },
      },
    },
  });

  if (!session || session.revokedAt !== null || session.expiresAt <= new Date()) {
    return null;
  }
  if (session.customer.erasedAt !== null || session.customer.phoneVerificationStatus === 'ANONYMIZED') {
    return null;
  }

  return {
    sessionId: session.id,
    cafeId: session.cafeId,
    customerId: session.customer.id,
    phoneNormalized: session.customer.phoneNormalized,
    displayName: session.customer.displayName,
    phoneVerificationStatus: session.customer.phoneVerificationStatus,
  };
}

export async function logoutCustomer(prisma: PrismaClient, auth: CustomerAuthContext): Promise<void> {
  await prisma.customerSession.updateMany({
    where: { id: auth.sessionId, cafeId: auth.cafeId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

type DbLike = Pick<PrismaClient, 'consentLog'>;

async function getLatestConsentMap(
  db: DbLike,
  cafeId: string,
  customerId: string,
): Promise<Record<ConsentPurpose, boolean>> {
  const rows = await db.consentLog.findMany({
    where: { cafeId, customerId },
    orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
    select: { purpose: true, granted: true },
  });

  const latest: Record<ConsentPurpose, boolean> = {
    TRANSACTIONAL_WHATSAPP: false,
    MARKETING_OPT_IN: false,
    FEEDBACK_CONTACT_OPT_IN: false,
    LIVE_LOCATION_SESSION: false,
  };
  const seen = new Set<ConsentPurpose>();
  for (const row of rows) {
    if (!seen.has(row.purpose)) {
      seen.add(row.purpose);
      latest[row.purpose] = row.granted;
    }
  }
  return latest;
}

function maskPhoneForDisplay(phoneNormalized: string | null): string | null {
  if (!phoneNormalized || phoneNormalized.length < 4) return null;
  return `***${phoneNormalized.slice(-4)}`;
}

export async function getCustomerMe(prisma: PrismaClient, auth: CustomerAuthContext) {
  const [consents, unpaidCount] = await Promise.all([
    getLatestConsentMap(prisma, auth.cafeId, auth.customerId),
    prisma.order.count({
      where: {
        cafeId: auth.cafeId,
        customerId: auth.customerId,
        orderStatus: 'COMPLETED',
        paymentStatus: { in: ['UNPAID', 'PARTIALLY_PAID', 'FAILED'] },
      },
    }),
  ]);

  return {
    customer: {
      id: auth.customerId,
      cafeId: auth.cafeId,
      displayName: auth.displayName,
      phoneMasked: maskPhoneForDisplay(auth.phoneNormalized),
      phoneVerificationStatus: auth.phoneVerificationStatus,
    },
    consents,
    hasBlockingUnpaidOrder: unpaidCount > 0,
  };
}

export async function recordCustomerConsent(
  prisma: PrismaClient,
  config: CustomerAuthConfig,
  auth: CustomerAuthContext,
  input: {
    purpose: ConsentPurpose;
    granted: boolean;
    source?: string;
  },
) {
  const entry = await prisma.consentLog.create({
    data: {
      cafeId: auth.cafeId,
      customerId: auth.customerId,
      purpose: input.purpose,
      granted: input.granted,
      noticeVersion: config.consentNoticeVersion,
      source: input.source ?? 'customer_settings',
    },
  });

  const consents = await getLatestConsentMap(prisma, auth.cafeId, auth.customerId);
  return {
    recorded: {
      id: entry.id,
      purpose: entry.purpose,
      granted: entry.granted,
      noticeVersion: entry.noticeVersion,
      recordedAt: entry.recordedAt.toISOString(),
    },
    consents,
  };
}
