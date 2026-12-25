/**
 * Invoice number formatting & UPI QR URI helpers (Stage 1).
 *
 * ASSUMPTIONS PENDING ACCOUNTANT CONFIRMATION (OQ-06):
 * - Format: `{CAFE2}{DEV2}/{FY4}/{SEQ6}` (exact 16 chars up to sequence 999999).
 * - Indian Financial Year runs April 1 through March 31 (e.g., Dec 2026 -> "2627").
 * - Separate consecutive sequence per (cafe, device, financialYear).
 */

const CODE2_REGEX = /^[A-Z0-9]{2}$/;
const FY4_REGEX = /^[0-9]{4}$/;
const PREFIX_REGEX = /^[A-Z0-9]{4}\/[0-9]{4}$/;
export const MAX_INVOICE_SEQUENCE = 999999;
export const MAX_INVOICE_LENGTH = 16;

export function getIndianFinancialYear(date: Date, timezone = 'Asia/Kolkata'): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value ?? date.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value ?? date.getUTCMonth() + 1);
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  const fy = `${String(startYear % 100).padStart(2, '0')}${String(endYear % 100).padStart(2, '0')}`;
  if (!FY4_REGEX.test(fy)) {
    throw new Error(`Invalid computed financial year: ${fy}`);
  }
  return fy;
}

export function buildInvoicePrefix(
  invoiceCafeCode: string,
  deviceCode: string,
  financialYear: string,
): string {
  if (!CODE2_REGEX.test(invoiceCafeCode)) {
    throw new Error('invoiceCafeCode must be exactly 2 uppercase alphanumeric characters.');
  }
  if (!CODE2_REGEX.test(deviceCode)) {
    throw new Error('deviceCode must be exactly 2 uppercase alphanumeric characters.');
  }
  if (!FY4_REGEX.test(financialYear)) {
    throw new Error('financialYear must be exactly 4 digits.');
  }
  return `${invoiceCafeCode}${deviceCode}/${financialYear}`;
}

export function formatInvoiceNumber(prefix: string, sequenceNumber: number): string {
  if (!PREFIX_REGEX.test(prefix)) {
    throw new Error('Invoice prefix must match ^[A-Z0-9]{4}/[0-9]{4}$.');
  }
  if (
    !Number.isInteger(sequenceNumber) ||
    sequenceNumber < 1 ||
    sequenceNumber > MAX_INVOICE_SEQUENCE
  ) {
    throw new Error(`Invoice sequenceNumber must be an integer between 1 and ${MAX_INVOICE_SEQUENCE}.`);
  }
  const formatted = `${prefix}/${String(sequenceNumber).padStart(6, '0')}`;
  if (formatted.length > MAX_INVOICE_LENGTH) {
    throw new Error(`Invoice number exceeds ${MAX_INVOICE_LENGTH} characters.`);
  }
  return formatted;
}

/**
 * Formats integer paise to INR decimal string ("220.00") with ZERO floating-point math.
 */
export function formatPaiseAsRupees(paise: number): string {
  const safe = Math.max(0, Math.trunc(paise));
  const rupees = Math.floor(safe / 100);
  const rem = String(safe % 100).padStart(2, '0');
  return `${rupees}.${rem}`;
}

export function buildUpiQrPayload(input: {
  upiId: string;
  upiPayeeName?: string | null;
  amountPaise: number;
  note?: string | null;
}): string {
  const params = new URLSearchParams();
  params.set('pa', input.upiId);
  if (input.upiPayeeName && input.upiPayeeName.trim().length > 0) {
    params.set('pn', input.upiPayeeName.trim());
  }
  params.set('am', formatPaiseAsRupees(input.amountPaise));
  params.set('cu', 'INR');
  if (input.note && input.note.trim().length > 0) {
    params.set('tn', input.note.trim().slice(0, 60));
  }
  return `upi://pay?${params.toString()}`;
}
