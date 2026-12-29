import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';

export class OtpError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

// ---- SMS delivery ----

export interface SmsSender {
  sendOtp(phone: string, code: string): Promise<void>;
}

/**
 * MSG91 OTP API. The OTP is generated and verified by us (hashed in otp_codes);
 * MSG91 only delivers it, using a DLT-approved template that contains ##OTP##.
 * Docs: https://docs.msg91.com/otp — confirm the template id and sender id in
 * the MSG91 dashboard before going live.
 */
export class Msg91Sender implements SmsSender {
  constructor(
    private readonly authKey = config.msg91.authKey,
    private readonly templateId = config.msg91.templateId,
    private readonly http: typeof fetch = fetch,
  ) {}

  async sendOtp(phone: string, code: string) {
    const url = new URL('https://control.msg91.com/api/v5/otp');
    url.searchParams.set('template_id', this.templateId);
    url.searchParams.set('mobile', `91${phone}`);
    url.searchParams.set('otp', code);
    const res = await this.http(url, {
      method: 'POST',
      headers: { authkey: this.authKey, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as { type?: string; message?: string };
    if (!res.ok || data.type !== 'success') {
      console.error('[otp] MSG91 send failed', res.status, data);
      throw new OtpError('We couldn’t send the OTP right now. Try again in a minute.', 502);
    }
  }
}

// ---- OTP issue / verify ----

export interface OtpService {
  readonly demo: boolean;
  readonly length: number;
  send(phone: string): Promise<void>;
  verify(phone: string, code: string): Promise<boolean>;
}

/** AUTH_DEMO_MODE: the fixed code (1234) works for every number and no SMS is sent. */
export class DemoOtpService implements OtpService {
  readonly demo = true;
  readonly length = config.demoOtp.length;
  async send(phone: string) {
    console.log(`[otp] demo OTP for ${phone} is ${config.demoOtp}`);
  }
  async verify(_phone: string, code: string) {
    return code === config.demoOtp;
  }
}

const hash = (phone: string, code: string) => createHmac('sha256', config.jwtSecret).update(`${phone}:${code}`).digest('hex');

export class SmsOtpService implements OtpService {
  readonly demo = false;
  readonly length = 6;

  constructor(private readonly sms: SmsSender = new Msg91Sender()) {}

  async send(phone: string) {
    const now = new Date();
    const recent = await db
      .select({ created_at: schema.otpCodes.created_at })
      .from(schema.otpCodes)
      .where(and(eq(schema.otpCodes.phone, phone), gt(schema.otpCodes.created_at, new Date(now.getTime() - 3600_000))))
      .orderBy(desc(schema.otpCodes.created_at));

    if (recent.length >= config.otpMaxPerHour) throw new OtpError('Too many OTP requests. Try again in an hour.', 429);
    const wait = recent[0] ? config.otpResendSeconds - Math.floor((now.getTime() - recent[0].created_at.getTime()) / 1000) : 0;
    if (wait > 0) throw new OtpError(`Wait ${wait} seconds before asking for a new OTP.`, 429);

    const code = String(randomInt(0, 10 ** this.length)).padStart(this.length, '0');
    await db.insert(schema.otpCodes).values({
      phone,
      code_hash: hash(phone, code),
      expires_at: new Date(now.getTime() + config.otpTtlSeconds * 1000),
    });
    await this.sms.sendOtp(phone, code);
  }

  async verify(phone: string, code: string) {
    const [row] = await db
      .select()
      .from(schema.otpCodes)
      .where(and(eq(schema.otpCodes.phone, phone), isNull(schema.otpCodes.consumed_at), gt(schema.otpCodes.expires_at, new Date())))
      .orderBy(desc(schema.otpCodes.created_at))
      .limit(1);
    if (!row) throw new OtpError('That OTP has expired. Ask for a new one.', 401);
    if (row.attempts >= config.otpMaxAttempts) throw new OtpError('Too many wrong tries. Ask for a new OTP.', 429);

    await db.update(schema.otpCodes).set({ attempts: row.attempts + 1 }).where(eq(schema.otpCodes.id, row.id));
    const a = Buffer.from(row.code_hash);
    const b = Buffer.from(hash(phone, code));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;

    await db.update(schema.otpCodes).set({ consumed_at: new Date() }).where(eq(schema.otpCodes.id, row.id));
    return true;
  }
}
