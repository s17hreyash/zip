import type { PhoneVerificationStatus, StaffRole } from '@prisma/client';

export interface StaffAuthContext {
  sessionId: string;
  userId: string;
  email: string | null;
  phoneNormalized: string | null;
  fullName: string;
  activeCafeId: string;
  role: StaffRole;
  permissionsJson: Record<string, unknown>;
  /** True when user has zero active memberships and signed in solely to view/respond to pending invitations. */
  invitationsOnly?: boolean;
}

export interface CustomerAuthContext {
  sessionId: string;
  cafeId: string;
  customerId: string;
  phoneNormalized: string | null;
  displayName: string | null;
  phoneVerificationStatus: PhoneVerificationStatus;
}

export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    staffAuth?: StaffAuthContext;
    customerAuth?: CustomerAuthContext;
  }
}
