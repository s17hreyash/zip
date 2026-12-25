import { z } from 'zod';
import { generateOpaqueToken, hashToken } from '../shared/crypto.js';
import { createPrismaClient } from '../shared/db.js';
import { loadDotEnvIfPresent, parseEnv } from '../shared/env.js';
import { writeAuditLog } from '../modules/audit/audit.service.js';

function readArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/**
 * Out-of-band operator recovery command for a locked-out Owner.
 * Requires host + database access. Never accepts or prints passwords.
 * Revokes all active sessions and issues a single-use 30-minute reset token.
 */
async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const env = parseEnv(process.env);
  const emailRaw = readArg('--email');
  const parsed = z.string().trim().toLowerCase().email().safeParse(emailRaw);

  if (!parsed.success) {
    throw new Error('Usage: npm run recover:owner -- --email owner@example.com');
  }

  const prisma = createPrismaClient(env.DATABASE_URL);
  try {
    const user = await prisma.user.findUnique({
      where: { email: parsed.data },
      include: {
        memberships: {
          where: { isActive: true },
          select: { cafeId: true, role: true },
        },
      },
    });

    if (!user || !user.memberships.some((m) => m.role === 'OWNER')) {
      throw new Error('No active OWNER account found for that email.');
    }

    const rawResetToken = generateOpaqueToken();
    const tokenHash = hashToken(rawResetToken);
    const expiresAt = new Date(Date.now() + env.RESET_TOKEN_TTL_MIN * 60 * 1000);

    await prisma.$transaction(async (tx) => {
      await tx.staffSession.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.passwordResetToken.create({
        data: {
          userId: user.id,
          cafeId: null,
          issuedByUserId: null,
          tokenHash,
          expiresAt,
        },
      });

      for (const m of user.memberships) {
        await writeAuditLog(tx, {
          cafeId: m.cafeId,
          actorUserId: null,
          actorRole: 'OPERATOR_CLI',
          action: 'owner.recovery_token_issued',
          entityType: 'user',
          entityId: user.id,
          metadata: { expiresAt: expiresAt.toISOString(), sessionsRevoked: true },
        });
      }
    });

    process.stdout.write(
      `Owner recovery token issued (shown ONCE; expires ${expiresAt.toISOString()}).\n` +
        `All existing sessions for this user have been revoked.\n` +
        `  resetToken: ${rawResetToken}\n` +
        `Complete reset via POST /api/v1/auth/staff/password-reset/confirm\n`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
