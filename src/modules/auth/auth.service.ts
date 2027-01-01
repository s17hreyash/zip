import { pbkdf2Sync, randomBytes } from 'node:crypto';
import type { PrismaClient, StaffRole } from '@prisma/client';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  runDummyPasswordCheck,
  verifyPassword,
} from '../../shared/crypto.js';
import { AppError, type StaffAuthContext } from '../../shared/types.js';
import { writeAuditLog } from '../audit/audit.service.js';

export interface AuthConfig {
  sessionTtlHours: number;
  resetTokenTtlMin: number;
  loginIpMaxPerMin?: number;
}

export interface LoginInput {
  identifier: string; // email OR normalized phone
  password: string;
}

export async function loginStaff(
  prisma: PrismaClient,
  config: AuthConfig,
  input: LoginInput,
) {
  const normalizedIdentifier = input.identifier.trim().toLowerCase();
  const user = await prisma.user.findFirst({
    where: {
      OR: [
        { email: normalizedIdentifier },
        { phoneNormalized: input.identifier.trim() },
      ],
    },
    include: {
      memberships: {
        where: { status: { in: ['ACTIVE', 'PENDING'] } },
        include: { cafe: { select: { id: true, slug: true, name: true } } },
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  const activeMemberships = (user?.memberships ?? []).filter(
    (m) => m.isActive && m.status === 'ACTIVE',
  );
  const pendingMemberships = (user?.memberships ?? []).filter(
    (m) => m.status === 'PENDING',
  );

  // Always run an Argon2id verify so account existence cannot be inferred from timing or message.
  if (!user || !user.isActive || (activeMemberships.length === 0 && pendingMemberships.length === 0)) {
    await runDummyPasswordCheck(input.password);
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid credentials.');
  }

  const valid = await verifyPassword(user.passwordHash, input.password);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid credentials.');
  }

  const invitationsOnly = activeMemberships.length === 0;
  const sessionMembership = (invitationsOnly ? pendingMemberships[0] : activeMemberships[0])!;
  const rawToken = generateOpaqueToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 3600 * 1000);

  await prisma.$transaction(async (tx) => {
    await tx.staffSession.create({
      data: {
        userId: user.id,
        activeCafeId: sessionMembership.cafeId,
        tokenHash,
        expiresAt,
      },
    });

    await writeAuditLog(tx, {
      cafeId: sessionMembership.cafeId,
      actorUserId: user.id,
      actorRole: invitationsOnly ? 'INVITED' : sessionMembership.role,
      action: invitationsOnly ? 'staff.login_invitations_only' : 'staff.login',
      entityType: 'staff_session',
      metadata: { expiresAt: expiresAt.toISOString(), invitationsOnly },
    });
  });

  return {
    rawToken,
    expiresAt,
    invitationsOnly,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
    },
    activeCafe: invitationsOnly ? null : sessionMembership.cafe,
    role: invitationsOnly ? null : sessionMembership.role,
    authorizedCafes: activeMemberships.map((m) => ({
      id: m.cafe.id,
      slug: m.cafe.slug,
      name: m.cafe.name,
      role: m.role,
    })),
    pendingInvitationCount: pendingMemberships.length,
  };
}

export async function authenticateStaffToken(
  prisma: PrismaClient,
  rawToken: string,
): Promise<StaffAuthContext | null> {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const session = await prisma.staffSession.findUnique({
    where: { tokenHash },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          phoneNormalized: true,
          fullName: true,
          isActive: true,
        },
      },
    },
  });

  if (!session || session.revokedAt !== null || session.expiresAt <= new Date()) {
    return null;
  }
  if (!session.user.isActive) {
    return null;
  }

  const membership = await prisma.cafeMembership.findUnique({
    where: {
      cafeId_userId: {
        cafeId: session.activeCafeId,
        userId: session.userId,
      },
    },
  });

  if (!membership || !membership.isActive || membership.status !== 'ACTIVE') {
    // Allow invitations-only session ONLY when the user has at least one PENDING invitation.
    const pending = await prisma.cafeMembership.findFirst({
      where: { userId: session.userId, status: 'PENDING' },
      select: { cafeId: true, role: true },
    });
    if (!pending) {
      return null;
    }
    return {
      sessionId: session.id,
      userId: session.user.id,
      email: session.user.email,
      phoneNormalized: session.user.phoneNormalized,
      fullName: session.user.fullName,
      activeCafeId: session.activeCafeId,
      role: pending.role,
      permissionsJson: {},
      invitationsOnly: true,
    };
  }

  return {
    sessionId: session.id,
    userId: session.user.id,
    email: session.user.email,
    phoneNormalized: session.user.phoneNormalized,
    fullName: session.user.fullName,
    activeCafeId: session.activeCafeId,
    role: membership.role,
    permissionsJson: (membership.permissionsJson as Record<string, unknown>) ?? {},
    invitationsOnly: false,
  };
}

export async function logoutStaff(prisma: PrismaClient, auth: StaffAuthContext): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.staffSession.updateMany({
      where: { id: auth.sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.invitationsOnly ? 'INVITED' : auth.role,
      action: 'staff.logout',
      entityType: 'staff_session',
      entityId: auth.sessionId,
    });
  });
}

export async function getStaffMe(prisma: PrismaClient, auth: StaffAuthContext) {
  const [memberships, pendingCount] = await Promise.all([
    prisma.cafeMembership.findMany({
      where: { userId: auth.userId, isActive: true, status: 'ACTIVE' },
      include: { cafe: { select: { id: true, slug: true, name: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.cafeMembership.count({
      where: { userId: auth.userId, status: 'PENDING' },
    }),
  ]);

  const active = auth.invitationsOnly
    ? undefined
    : memberships.find((m) => m.cafeId === auth.activeCafeId);
  return {
    user: {
      id: auth.userId,
      email: auth.email,
      fullName: auth.fullName,
    },
    invitationsOnly: Boolean(auth.invitationsOnly),
    pendingInvitationCount: pendingCount,
    activeCafe: active?.cafe ?? null,
    role: auth.invitationsOnly ? null : auth.role,
    permissions: auth.invitationsOnly ? {} : auth.permissionsJson,
    authorizedCafes: memberships.map((m) => ({
      id: m.cafe.id,
      slug: m.cafe.slug,
      name: m.cafe.name,
      role: m.role,
    })),
  };
}

export async function switchStaffCafe(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  targetCafeId: string,
) {
  const membership = await prisma.cafeMembership.findUnique({
    where: {
      cafeId_userId: {
        cafeId: targetCafeId,
        userId: auth.userId,
      },
    },
    include: { cafe: { select: { id: true, slug: true, name: true } } },
  });

  if (!membership || !membership.isActive || membership.status !== 'ACTIVE') {
    throw new AppError(403, 'CAFE_ACCESS_DENIED', 'You do not have access to that cafe.');
  }

  await prisma.$transaction(async (tx) => {
    await tx.staffSession.update({
      where: { id: auth.sessionId },
      data: { activeCafeId: targetCafeId, lastSeenAt: new Date() },
    });
    await writeAuditLog(tx, {
      cafeId: targetCafeId,
      actorUserId: auth.userId,
      actorRole: membership.role,
      action: 'staff.switch_cafe',
      entityType: 'staff_session',
      entityId: auth.sessionId,
      metadata: { fromCafeId: auth.activeCafeId, toCafeId: targetCafeId },
    });
  });

  return {
    activeCafe: membership.cafe,
    role: membership.role,
  };
}

export interface InviteMemberInput {
  email: string;
  fullName: string;
  role: StaffRole;
  permissionsJson?: Record<string, unknown>;
}

/**
 * Invites a staff member to the Owner's active cafe.
 * SECURITY:
 * - Never accepts or assigns a default password.
 * - If the email already belongs to an existing account (e.g. at another cafe),
 *   NO invite/reset token is generated and the password is NEVER touched or revealed.
 *   They simply log in with their existing password and switch cafes.
 * - If the email is new, creates the user with an unusable random Argon2id hash
 *   and issues a single-use 30-minute token so they set their own password.
 */
export async function inviteCafeMember(
  prisma: PrismaClient,
  config: AuthConfig,
  auth: StaffAuthContext,
  input: InviteMemberInput,
) {
  const emailNormalized = input.email.trim().toLowerCase();

  return prisma.$transaction(async (tx) => {
    const existingUser = await tx.user.findUnique({
      where: { email: emailNormalized },
      include: {
        memberships: {
          where: { cafeId: auth.activeCafeId },
          select: { id: true, isActive: true, status: true },
        },
      },
    });

    if (existingUser) {
      const local = existingUser.memberships[0];
      if (local && local.isActive && local.status === 'ACTIVE') {
        throw new AppError(409, 'ALREADY_MEMBER', 'This user is already an active member of this cafe.');
      }
      if (local && local.status === 'PENDING') {
        throw new AppError(409, 'INVITE_ALREADY_PENDING', 'An invitation is already pending for this user.');
      }

      // Existing accounts always receive a PENDING membership with NO access until they log in and accept.
      const membership = local
        ? await tx.cafeMembership.update({
            where: { id: local.id },
            data: {
              role: input.role,
              status: 'PENDING',
              isActive: false,
              acceptedAt: null,
              invitedByUserId: auth.userId,
              revokedAt: null,
              permissionsJson: (input.permissionsJson ?? {}) as object,
            },
          })
        : await tx.cafeMembership.create({
            data: {
              cafeId: auth.activeCafeId,
              userId: existingUser.id,
              role: input.role,
              status: 'PENDING',
              isActive: false,
              invitedByUserId: auth.userId,
              permissionsJson: (input.permissionsJson ?? {}) as object,
            },
          });

      await writeAuditLog(tx, {
        cafeId: auth.activeCafeId,
        actorUserId: auth.userId,
        actorRole: auth.role,
        action: 'staff.member_invited_existing_account',
        entityType: 'cafe_membership',
        entityId: membership.id,
        metadata: { targetUserId: existingUser.id, role: input.role, status: 'PENDING' },
      });

      return {
        membershipId: membership.id,
        userId: existingUser.id,
        role: membership.role,
        status: membership.status,
        existingAccount: true,
        inviteToken: null,
        expiresAt: null,
      };
    }

    // Brand-new account: unusable random Argon2id secret + one-time set-password token.
    const unusableRandomHash = await hashPassword(generateOpaqueToken());
    const newUser = await tx.user.create({
      data: {
        email: emailNormalized,
        fullName: input.fullName.trim(),
        passwordHash: unusableRandomHash,
      },
    });

    const membership = await tx.cafeMembership.create({
      data: {
        cafeId: auth.activeCafeId,
        userId: newUser.id,
        role: input.role,
        status: 'ACTIVE',
        isActive: true,
        invitedByUserId: auth.userId,
        acceptedAt: new Date(),
        permissionsJson: (input.permissionsJson ?? {}) as object,
      },
    });

    const rawInviteToken = generateOpaqueToken();
    const tokenHash = hashToken(rawInviteToken);
    const expiresAt = new Date(Date.now() + config.resetTokenTtlMin * 60 * 1000);

    await tx.passwordResetToken.create({
      data: {
        userId: newUser.id,
        cafeId: auth.activeCafeId,
        issuedByUserId: auth.userId,
        tokenHash,
        expiresAt,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.member_invited',
      entityType: 'cafe_membership',
      entityId: membership.id,
      metadata: { targetUserId: newUser.id, role: input.role },
    });

    return {
      membershipId: membership.id,
      userId: newUser.id,
      role: membership.role,
      status: membership.status,
      existingAccount: false,
      inviteToken: rawInviteToken,
      expiresAt: expiresAt.toISOString(),
    };
  });
}

export async function listPendingInvitations(prisma: PrismaClient, userId: string) {
  const rows = await prisma.cafeMembership.findMany({
    where: { userId, status: 'PENDING' },
    include: { cafe: { select: { id: true, slug: true, name: true } } },
    orderBy: { updatedAt: 'desc' },
  });
  return rows.map((row) => ({
    id: row.id,
    cafe: row.cafe,
    role: row.role,
    status: row.status,
    invitedByUserId: row.invitedByUserId,
    invitedAt: row.updatedAt.toISOString(),
  }));
}

export async function respondToInvitation(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  membershipId: string,
  decision: 'ACCEPT' | 'DECLINE',
) {
  return prisma.$transaction(async (tx) => {
    const invite = await tx.cafeMembership.findFirst({
      where: {
        id: membershipId,
        userId: auth.userId,
        status: 'PENDING',
      },
      include: { cafe: { select: { id: true, slug: true, name: true } } },
    });

    if (!invite) {
      throw new AppError(404, 'NOT_FOUND', 'Pending invitation not found.');
    }

    const now = new Date();
    const updated = await tx.cafeMembership.update({
      where: { id: invite.id },
      data:
        decision === 'ACCEPT'
          ? { status: 'ACTIVE', isActive: true, acceptedAt: now, revokedAt: null }
          : { status: 'DECLINED', isActive: false, revokedAt: now },
    });

    // If the user logged in with an invitations-only session, promote the session to the newly accepted cafe.
    if (decision === 'ACCEPT' && auth.invitationsOnly) {
      await tx.staffSession.update({
        where: { id: auth.sessionId },
        data: { activeCafeId: invite.cafeId, lastSeenAt: now },
      });
    }

    await writeAuditLog(tx, {
      cafeId: invite.cafeId,
      actorUserId: auth.userId,
      actorRole: updated.role,
      action: decision === 'ACCEPT' ? 'staff.invitation_accepted' : 'staff.invitation_declined',
      entityType: 'cafe_membership',
      entityId: invite.id,
    });

    return {
      membershipId: updated.id,
      cafe: invite.cafe,
      role: updated.role,
      status: updated.status,
      isActive: updated.isActive,
      acceptedAt: updated.acceptedAt?.toISOString() ?? null,
    };
  });
}

export async function listCafeMembers(prisma: PrismaClient, cafeId: string) {
  const rows = await prisma.cafeMembership.findMany({
    where: { cafeId },
    include: {
      user: {
        select: { id: true, email: true, fullName: true, isActive: true },
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  return rows.map((row) => ({
    membershipId: row.id,
    userId: row.userId,
    fullName: row.user.fullName,
    email: row.user.email,
    role: row.role,
    status: row.status,
    isActive: row.isActive && row.status === 'ACTIVE' && row.user.isActive,
    pinVersion: row.pinVersion,
    permissions: row.permissionsJson,
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  }));
}

export interface UpdateMemberInput {
  role?: StaffRole;
  isActive?: boolean;
  permissionsJson?: Record<string, unknown>;
}

/**
 * Updating a role or deactivating a member immediately revokes their active
 * sessions for this cafe and increments pin_version for offline revocation.
 */
export async function updateCafeMember(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  membershipId: string,
  input: UpdateMemberInput,
) {
  return prisma.$transaction(async (tx) => {
    // Serialize concurrent owner role/deactivation changes for this cafe.
    await tx.$queryRaw`SELECT id FROM cafes WHERE id = ${auth.activeCafeId}::uuid FOR UPDATE`;

    const existing = await tx.cafeMembership.findFirst({
      where: { id: membershipId, cafeId: auth.activeCafeId },
    });
    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Staff member not found.');
    }

    if (
      input.isActive === true &&
      (existing.status === 'PENDING' ||
        existing.status === 'DECLINED' ||
        (existing.status === 'REVOKED' && existing.acceptedAt === null))
    ) {
      throw new AppError(
        409,
        'INVITE_NOT_ACCEPTED',
        'Only a previously accepted membership can be reactivated. Send a new invitation instead.',
      );
    }

    const roleChanged = input.role !== undefined && input.role !== existing.role;
    const deactivating = input.isActive === false && existing.isActive;
    const removingOwner =
      existing.role === 'OWNER' &&
      existing.isActive &&
      ((input.role !== undefined && input.role !== 'OWNER') || input.isActive === false);

    if (removingOwner) {
      const otherActiveOwners = await tx.cafeMembership.count({
        where: {
          cafeId: auth.activeCafeId,
          role: 'OWNER',
          isActive: true,
          id: { not: existing.id },
        },
      });
      if (otherActiveOwners === 0) {
        throw new AppError(
          409,
          'LAST_ACTIVE_OWNER_REQUIRED',
          'A cafe must always have at least one active owner.',
        );
      }
    }

    const mustRevokeSessions = roleChanged || deactivating;

    const updated = await tx.cafeMembership.update({
      where: { id: existing.id },
      data: {
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.permissionsJson !== undefined
          ? { permissionsJson: input.permissionsJson as object }
          : {}),
        ...(mustRevokeSessions ? { pinVersion: { increment: 1 } } : {}),
        ...(deactivating ? { status: 'REVOKED', revokedAt: new Date() } : {}),
        ...(input.isActive === true ? { status: 'ACTIVE', revokedAt: null } : {}),
      },
    });

    if (mustRevokeSessions) {
      await tx.staffSession.updateMany({
        where: {
          userId: existing.userId,
          activeCafeId: auth.activeCafeId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });
    }

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.member_updated',
      entityType: 'cafe_membership',
      entityId: existing.id,
      metadata: {
        targetUserId: existing.userId,
        previousRole: existing.role,
        newRole: updated.role,
        previousActive: existing.isActive,
        newActive: updated.isActive,
        sessionsRevoked: mustRevokeSessions,
      },
    });

    return {
      membershipId: updated.id,
      userId: updated.userId,
      role: updated.role,
      isActive: updated.isActive,
      pinVersion: updated.pinVersion,
      revokedAt: updated.revokedAt?.toISOString() ?? null,
    };
  });
}

/**
 * Owner-issued one-time password reset token.
 * SECURITY: Rejects with 403 MULTI_CAFE_USER_RESET_FORBIDDEN if the target user
 * holds an active membership in ANY other cafe, because passwords are shared
 * across cafes.
 */
export async function issueStaffPasswordResetToken(
  prisma: PrismaClient,
  config: AuthConfig,
  auth: StaffAuthContext,
  targetUserId: string,
) {
  const targetMembership = await prisma.cafeMembership.findUnique({
    where: {
      cafeId_userId: {
        cafeId: auth.activeCafeId,
        userId: targetUserId,
      },
    },
  });

  if (!targetMembership || !targetMembership.isActive || targetMembership.status !== 'ACTIVE') {
    throw new AppError(404, 'NOT_FOUND', 'Staff member not found in this cafe.');
  }

  const otherActiveMembership = await prisma.cafeMembership.findFirst({
    where: {
      userId: targetUserId,
      isActive: true,
      status: 'ACTIVE',
      cafeId: { not: auth.activeCafeId },
    },
    select: { id: true },
  });

  if (otherActiveMembership) {
    // Written outside any rolled-back transaction so the blocked attempt is durably audited.
    await writeAuditLog(prisma, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.password_reset_blocked_multi_cafe',
      entityType: 'user',
      entityId: targetUserId,
    });
    throw new AppError(
      403,
      'MULTI_CAFE_USER_RESET_FORBIDDEN',
      'This user belongs to another cafe. Use operator recovery or verified self-service reset instead.',
    );
  }

  const rawResetToken = generateOpaqueToken();
  const tokenHash = hashToken(rawResetToken);
  const expiresAt = new Date(Date.now() + config.resetTokenTtlMin * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    // Invalidate all prior unconsumed reset tokens for this user.
    await tx.passwordResetToken.updateMany({
      where: { userId: targetUserId, consumedAt: null },
      data: { consumedAt: new Date() },
    });

    await tx.passwordResetToken.create({
      data: {
        userId: targetUserId,
        cafeId: auth.activeCafeId,
        issuedByUserId: auth.userId,
        tokenHash,
        expiresAt,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.password_reset_issued',
      entityType: 'user',
      entityId: targetUserId,
      metadata: { expiresAt: expiresAt.toISOString() },
    });
  });

  return {
    resetToken: rawResetToken,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Consumes a one-time reset token atomically, rechecks multi-cafe rule for
 * Owner-issued tokens, invalidates all other reset tokens, updates Argon2id
 * password, revokes ALL active sessions, and bumps pin_version.
 */
export async function confirmPasswordReset(
  prisma: PrismaClient,
  rawResetToken: string,
  newPassword: string,
): Promise<void> {
  const tokenHash = hashToken(rawResetToken);
  const newPasswordHash = await hashPassword(newPassword);

  let blockedMultiCafeAudit: { cafeId: string; userId: string } | undefined;

  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const tokenRow = await tx.passwordResetToken.findUnique({
      where: { tokenHash },
    });

    if (!tokenRow || tokenRow.consumedAt !== null || tokenRow.expiresAt <= now) {
      throw new AppError(400, 'INVALID_RESET_TOKEN', 'Reset token is invalid or expired.');
    }

    // Serialize concurrent reset attempts for this user.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${tokenRow.userId}::uuid FOR UPDATE`;

    // Recheck multi-cafe rule at consume time for Owner-issued tokens (cafeId !== null).
    if (tokenRow.cafeId !== null) {
      const otherActiveMembership = await tx.cafeMembership.findFirst({
        where: {
          userId: tokenRow.userId,
          isActive: true,
          status: 'ACTIVE',
          cafeId: { not: tokenRow.cafeId },
        },
        select: { id: true },
      });
      if (otherActiveMembership) {
        blockedMultiCafeAudit = { cafeId: tokenRow.cafeId, userId: tokenRow.userId };
        return;
      }
    }

    // Atomic conditional consume prevents parallel reuse of the same token.
    const consumed = await tx.passwordResetToken.updateMany({
      where: {
        id: tokenRow.id,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });

    if (consumed.count !== 1) {
      throw new AppError(400, 'INVALID_RESET_TOKEN', 'Reset token is invalid or expired.');
    }

    // Invalidate all other unconsumed reset tokens for this user.
    await tx.passwordResetToken.updateMany({
      where: {
        userId: tokenRow.userId,
        id: { not: tokenRow.id },
        consumedAt: null,
      },
      data: { consumedAt: now },
    });

    await tx.user.update({
      where: { id: tokenRow.userId },
      data: { passwordHash: newPasswordHash },
    });

    await tx.staffSession.updateMany({
      where: { userId: tokenRow.userId, revokedAt: null },
      data: { revokedAt: now },
    });

    await tx.cafeMembership.updateMany({
      where: { userId: tokenRow.userId, isActive: true, status: 'ACTIVE' },
      data: { pinVersion: { increment: 1 } },
    });

    const memberships = await tx.cafeMembership.findMany({
      where: { userId: tokenRow.userId, isActive: true, status: 'ACTIVE' },
      select: { cafeId: true },
    });

    for (const m of memberships) {
      await writeAuditLog(tx, {
        cafeId: m.cafeId,
        actorUserId: tokenRow.userId,
        action: 'staff.password_reset_completed',
        entityType: 'user',
        entityId: tokenRow.userId,
        metadata: { sessionsRevoked: true },
      });
    }
  });

  if (blockedMultiCafeAudit) {
    await writeAuditLog(prisma, {
      cafeId: blockedMultiCafeAudit.cafeId,
      actorUserId: blockedMultiCafeAudit.userId,
      action: 'staff.password_reset_confirm_blocked_multi_cafe',
      entityType: 'user',
      entityId: blockedMultiCafeAudit.userId,
    });
    throw new AppError(
      403,
      'MULTI_CAFE_USER_RESET_FORBIDDEN',
      'This user belongs to another cafe. Use operator recovery or verified self-service reset instead.',
    );
  }
}

export const OFFLINE_PIN_LENGTH = 6;
export const OFFLINE_PIN_ALGORITHM = 'PBKDF2-SHA256';
export const OFFLINE_PIN_ITERATIONS = 210000;
const OFFLINE_PIN_KEY_LEN = 32;

function deriveOfflinePinVerifier(pin: string, saltHex: string): string {
  return pbkdf2Sync(
    pin,
    Buffer.from(saltHex, 'hex'),
    OFFLINE_PIN_ITERATIONS,
    OFFLINE_PIN_KEY_LEN,
    'sha256',
  ).toString('hex');
}

/**
 * Sets or rotates the signed-in staff member's 6-digit offline unlock PIN
 * for their active cafe.
 *
 * SECURITY:
 * - Stored server-side as both an Argon2id hash (offlinePinHash) and a salted
 *   PBKDF2-SHA256 verifier (offlinePinSalt + offlinePinVerifier) for offline
 *   WebCrypto verification. Raw PIN is never stored, returned, or logged.
 * - Offline PIN is strictly separate from user.passwordHash and must NEVER
 *   grant online login.
 */
export async function setMyOfflinePin(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  pin: string,
) {
  if (!/^\d{6}$/.test(pin)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Offline PIN must be exactly 6 digits.');
  }

  const offlinePinHash = await hashPassword(pin);
  const offlinePinSalt = randomBytes(16).toString('hex');
  const offlinePinVerifier = deriveOfflinePinVerifier(pin, offlinePinSalt);

  return prisma.$transaction(async (tx) => {
    const existing = await tx.cafeMembership.findUnique({
      where: {
        cafeId_userId: {
          cafeId: auth.activeCafeId,
          userId: auth.userId,
        },
      },
    });

    if (!existing || !existing.isActive || existing.status !== 'ACTIVE') {
      throw new AppError(404, 'NOT_FOUND', 'Active cafe membership not found.');
    }

    const updated = await tx.cafeMembership.update({
      where: { id: existing.id },
      data: {
        offlinePinEnabled: true,
        offlinePinHash,
        offlinePinSalt,
        offlinePinVerifier,
        pinVersion: { increment: 1 },
        pinLockedOfflineUntilReset: false,
      },
      select: {
        offlinePinEnabled: true,
        pinVersion: true,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.offline_pin_set',
      entityType: 'cafe_membership',
      entityId: existing.id,
      metadata: {
        pinVersion: updated.pinVersion,
        pinLength: OFFLINE_PIN_LENGTH,
      },
    });

    return {
      offlinePinEnabled: updated.offlinePinEnabled,
      pinVersion: updated.pinVersion,
      pinLength: OFFLINE_PIN_LENGTH,
    };
  });
}

/**
 * Resets an offline-locked staff member's PIN lockout flag so they appear
 * again in device sync-auth bundles. Owner or Manager only, same cafe only.
 */
export async function resetMemberOfflinePinLock(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  targetUserId: string,
) {
  if (auth.role !== 'OWNER' && auth.role !== 'MANAGER') {
    throw new AppError(403, 'FORBIDDEN', 'Only an Owner or Manager can reset an offline PIN lock.');
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.cafeMembership.findUnique({
      where: {
        cafeId_userId: {
          cafeId: auth.activeCafeId,
          userId: targetUserId,
        },
      },
    });

    if (!existing || !existing.isActive || existing.status !== 'ACTIVE') {
      throw new AppError(404, 'NOT_FOUND', 'Staff member not found in this cafe.');
    }

    const updated = await tx.cafeMembership.update({
      where: { id: existing.id },
      data: {
        pinLockedOfflineUntilReset: false,
        pinVersion: { increment: 1 },
      },
      select: {
        userId: true,
        pinLockedOfflineUntilReset: true,
        pinVersion: true,
      },
    });

    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      action: 'staff.offline_pin_lock_reset',
      entityType: 'cafe_membership',
      entityId: existing.id,
      metadata: {
        targetUserId,
        pinVersion: updated.pinVersion,
      },
    });

    return {
      userId: updated.userId,
      pinLockedOfflineUntilReset: updated.pinLockedOfflineUntilReset,
      pinVersion: updated.pinVersion,
    };
  });
}

export interface SyncDeviceAuthCachedUser {
  userId: string;
  pinVersion: number;
}

/**
 * Returns the offline PIN verification bundle for a physical billing device,
 * strictly scoped to auth.activeCafeId. Never returns raw PINs, Argon2id
 * hashes, or online password hashes.
 */
export async function syncDeviceOfflineAuth(
  prisma: PrismaClient,
  auth: StaffAuthContext,
  deviceId: string,
  cachedUsers: SyncDeviceAuthCachedUser[] = [],
) {
  const device = await prisma.device.findFirst({
    where: {
      id: deviceId,
      cafeId: auth.activeCafeId,
    },
  });

  if (!device) {
    throw new AppError(404, 'NOT_FOUND', 'Device not found in this cafe.');
  }

  if (device.status === 'REVOKED' || device.revokedAt !== null) {
    throw new AppError(
      403,
      'DEVICE_REVOKED',
      'This device has been revoked. Wipe cached offline auth data.',
      { wipeOfflineAuth: true },
    );
  }

  if (device.isVirtualOnline) {
    throw new AppError(
      400,
      'VIRTUAL_DEVICE_NOT_ALLOWED',
      'Offline auth sync is only allowed for physical cafe devices.',
    );
  }

  const now = new Date();
  const [settings, memberships] = await Promise.all([
    prisma.cafeSettings.findUnique({
      where: { cafeId: auth.activeCafeId },
      select: {
        offlinePinWindowHours: true,
        offlineIdleLockMin: true,
      },
    }),
    prisma.cafeMembership.findMany({
      where: {
        cafeId: auth.activeCafeId,
        status: 'ACTIVE',
        isActive: true,
        offlinePinEnabled: true,
        pinLockedOfflineUntilReset: false,
        offlinePinSalt: { not: null },
        offlinePinVerifier: { not: null },
        user: { isActive: true },
      },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const offlinePinWindowHours = settings?.offlinePinWindowHours ?? 72;
  const offlineIdleLockMin = settings?.offlineIdleLockMin ?? 15;
  const offlineAuthExpiresAt = new Date(now.getTime() + offlinePinWindowHours * 3600 * 1000);

  const staff = memberships.map((m) => ({
    userId: m.userId,
    fullName: m.user.fullName,
    role: m.role,
    pinVersion: m.pinVersion,
    pinSalt: m.offlinePinSalt!,
    pinVerifier: m.offlinePinVerifier!,
  }));

  const eligibleUserIds = new Set(staff.map((s) => s.userId));
  const removedUserIds = Array.from(
    new Set(cachedUsers.map((c) => c.userId).filter((id) => !eligibleUserIds.has(id))),
  );

  await prisma.$transaction(async (tx) => {
    await tx.device.update({
      where: { id: device.id },
      data: { lastAuthSyncAt: now },
    });
    await writeAuditLog(tx, {
      cafeId: auth.activeCafeId,
      actorUserId: auth.userId,
      actorRole: auth.role,
      deviceId: device.id,
      action: 'device.auth_synced',
      entityType: 'device',
      entityId: device.id,
      metadata: {
        staffCount: staff.length,
        removedCount: removedUserIds.length,
        offlinePinWindowHours,
        offlineIdleLockMin,
        offlineAuthExpiresAt: offlineAuthExpiresAt.toISOString(),
      },
    });
  });

  return {
    cafeId: auth.activeCafeId,
    deviceId: device.id,
    deviceCode: device.deviceCode,
    syncedAt: now.toISOString(),
    offlineAuthExpiresAt: offlineAuthExpiresAt.toISOString(),
    offlinePinWindowHours,
    offlineIdleLockMin,
    pinLength: OFFLINE_PIN_LENGTH,
    pinAlgorithm: OFFLINE_PIN_ALGORITHM,
    pinIterations: OFFLINE_PIN_ITERATIONS,
    staff,
    removedUserIds,
  };
}
