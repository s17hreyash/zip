import type { StaffRole } from '@prisma/client';

export interface StaffAuthContext {
  sessionId: string;
  userId: string;
  email: string | null;
  phoneNormalized: string | null;
  fullName: string;
  activeCafeId: string;
  role: StaffRole;
  permissionsJson: Record<string, unknown>;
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
  }
}
