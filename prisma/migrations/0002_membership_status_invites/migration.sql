-- Add MembershipStatus to support pending invitations for existing multi-cafe accounts.
CREATE TYPE "membership_status" AS ENUM ('PENDING', 'ACTIVE', 'DECLINED', 'REVOKED');

ALTER TABLE "cafe_memberships"
  ADD COLUMN "status" "membership_status" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "invited_by_user_id" UUID,
  ADD COLUMN "accepted_at" TIMESTAMPTZ(6);
