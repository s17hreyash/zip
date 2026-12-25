import { randomUUID } from 'node:crypto';

export interface SendOtpInput {
  cafeId: string;
  cafeName: string;
  phoneNormalized: string;
  otpCode: string;
  ttlMin: number;
}

export interface WhatsAppAdapter {
  readonly providerName: string;
  sendOtp(input: SendOtpInput): Promise<{ providerMessageId: string }>;
}

export interface MockWhatsAppAdapterOptions {
  nodeEnv: 'development' | 'test' | 'production';
  /**
   * Optional test-only callback invoked in memory so automated tests can verify OTP delivery
   * without storing raw OTPs in the database, notification_outbox, or logs.
   */
  onOtpDelivered?: (event: { cafeId: string; phoneNormalized: string; otpCode: string }) => void;
}

/**
 * Local development and test-only mock WhatsApp adapter.
 * HARD SECURITY GUARD: Impossible to construct or invoke when NODE_ENV === 'production'.
 * NEVER logs phone numbers or OTP codes and NEVER persists raw OTPs.
 */
export class MockWhatsAppAdapter implements WhatsAppAdapter {
  public readonly providerName = 'mock';
  private readonly nodeEnv: 'development' | 'test' | 'production';
  private readonly onOtpDelivered?: MockWhatsAppAdapterOptions['onOtpDelivered'];
  private readonly devOtpCache = new Map<string, { otpCode: string; expiresAtMs: number }>();

  constructor(options: MockWhatsAppAdapterOptions) {
    if (options.nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
      throw new Error('SECURITY ERROR: MockWhatsAppAdapter cannot be enabled in production.');
    }
    this.nodeEnv = options.nodeEnv;
    this.onOtpDelivered = options.onOtpDelivered;
  }

  async sendOtp(input: SendOtpInput): Promise<{ providerMessageId: string }> {
    if (this.nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
      throw new Error('SECURITY ERROR: MockWhatsAppAdapter cannot send messages in production.');
    }
    const key = `${input.cafeId}:${input.phoneNormalized}`;
    this.devOtpCache.set(key, {
      otpCode: input.otpCode,
      expiresAtMs: Date.now() + input.ttlMin * 60_000,
    });
    if (this.onOtpDelivered) {
      this.onOtpDelivered({
        cafeId: input.cafeId,
        phoneNormalized: input.phoneNormalized,
        otpCode: input.otpCode,
      });
    }
    return { providerMessageId: `mock_${randomUUID()}` };
  }

  /**
   * Strictly development/test-only in-memory lookup so non-technical founders
   * can read mock OTPs without printing them to logs or storing raw codes in DB.
   * IMPOSSIBLE in production.
   */
  getLatestOtpForDev(cafeId: string, phoneNormalized: string): string | null {
    if (this.nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
      throw new Error('SECURITY ERROR: Dev OTP lookup is disabled in production.');
    }
    const key = `${cafeId}:${phoneNormalized}`;
    const entry = this.devOtpCache.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= Date.now()) {
      this.devOtpCache.delete(key);
      return null;
    }
    return entry.otpCode;
  }
}

export function createWhatsAppAdapter(config: {
  provider: 'mock' | string;
  nodeEnv: 'development' | 'test' | 'production';
}): WhatsAppAdapter {
  if (config.provider === 'mock') {
    return new MockWhatsAppAdapter({ nodeEnv: config.nodeEnv });
  }
  throw new Error(`Unsupported WHATSAPP_PROVIDER: ${config.provider}`);
}
