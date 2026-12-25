import { AppError } from './types.js';

/**
 * Normalizes Indian 10-digit mobile numbers or E.164 international phone numbers
 * into strict E.164 format (e.g. "+919876543210"). Throws 400 on invalid input.
 */
export function normalizePhone(rawPhone: string): string {
  const cleaned = rawPhone.trim().replace(/[\s\-()]/g, '');

  // 10-digit Indian mobile number shorthand
  if (/^[6-9]\d{9}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }

  // 12-digit Indian number without leading +
  if (/^91[6-9]\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }

  // Explicit +91 Indian mobile number
  if (/^\+91[6-9]\d{9}$/.test(cleaned)) {
    return cleaned;
  }

  // Generic E.164 fallback (8 to 15 digits)
  if (/^\+[1-9]\d{7,14}$/.test(cleaned)) {
    return cleaned;
  }

  throw new AppError(400, 'INVALID_PHONE', 'Please enter a valid mobile number.');
}
