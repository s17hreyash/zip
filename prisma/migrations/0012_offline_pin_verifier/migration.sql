-- M8.1: Store per-membership salted PBKDF2-SHA256 offline PIN verifier
-- (alongside Argon2id offline_pin_hash) so billing devices can verify the
-- 6-digit offline PIN locally via WebCrypto without ever receiving raw PINs,
-- Argon2id hashes, or online password hashes.

ALTER TABLE "cafe_memberships"
  ADD COLUMN IF NOT EXISTS "offline_pin_salt" TEXT,
  ADD COLUMN IF NOT EXISTS "offline_pin_verifier" TEXT;
