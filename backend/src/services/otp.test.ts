import '../test/env.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db/index.js';
import { fakeFetch, freshDb } from '../test/helpers.js';
import { DemoOtpService, Msg91Sender, SmsOtpService, type SmsSender } from './otp.js';

class CapturingSender implements SmsSender {
  sent: { phone: string; code: string }[] = [];
  async sendOtp(phone: string, code: string) {
    this.sent.push({ phone, code });
  }
}

const PHONE = '9812345678';
let sms: CapturingSender;
let otp: SmsOtpService;

beforeEach(async () => {
  await freshDb();
  sms = new CapturingSender();
  otp = new SmsOtpService(sms);
});

test('sends a 6-digit code, stores only a hash, and accepts it once', async () => {
  await otp.send(PHONE);
  const { code } = sms.sent[0];
  assert.match(code, /^\d{6}$/);
  const [row] = await db.select().from(schema.otpCodes).where(eq(schema.otpCodes.phone, PHONE));
  assert.ok(!row.code_hash.includes(code));

  assert.equal(await otp.verify(PHONE, code === '000000' ? '111111' : '000000'), false);
  assert.equal(await otp.verify(PHONE, code), true);
  await assert.rejects(otp.verify(PHONE, code), /expired/, 'a code works once');
});

test('locks a code after 5 wrong tries', async () => {
  await otp.send(PHONE);
  const wrong = sms.sent[0].code === '999999' ? '999998' : '999999';
  for (let i = 0; i < 5; i++) assert.equal(await otp.verify(PHONE, wrong), false);
  await assert.rejects(otp.verify(PHONE, sms.sent[0].code), /Too many wrong tries/);
});

test('expired codes are refused', async () => {
  await otp.send(PHONE);
  await db.update(schema.otpCodes).set({ expires_at: new Date(Date.now() - 1000) });
  await assert.rejects(otp.verify(PHONE, sms.sent[0].code), /expired/);
});

test('resend cooldown and hourly cap', async () => {
  await otp.send(PHONE);
  await assert.rejects(otp.send(PHONE), /Wait \d+ seconds/);
  // Age the rows past the cooldown to hit the hourly cap.
  for (let i = 0; i < 4; i++) {
    await db.update(schema.otpCodes).set({ created_at: new Date(Date.now() - 60_000) });
    await otp.send(PHONE);
  }
  await db.update(schema.otpCodes).set({ created_at: new Date(Date.now() - 60_000) });
  await assert.rejects(otp.send(PHONE), /Too many OTP requests/);
});

test('MSG91 sender calls the OTP API with template, 91-prefixed mobile and our code', async () => {
  const fake = fakeFetch({ 'POST control.msg91.com/api/v5/otp': () => ({ json: { type: 'success' } }) });
  await new Msg91Sender('auth-key', 'tmpl-1', fake.fetch).sendOtp(PHONE, '123456');
  const url = new URL(fake.calls[0].url);
  assert.equal(url.searchParams.get('template_id'), 'tmpl-1');
  assert.equal(url.searchParams.get('mobile'), `91${PHONE}`);
  assert.equal(url.searchParams.get('otp'), '123456');

  const failing = fakeFetch({ 'POST control.msg91.com/api/v5/otp': () => ({ json: { type: 'error', message: 'bad template' } }) });
  await assert.rejects(new Msg91Sender('k', 't', failing.fetch).sendOtp(PHONE, '1'), /couldn’t send/);
});

test('demo mode accepts only the fixed OTP', async () => {
  const demo = new DemoOtpService();
  assert.equal(await demo.verify(PHONE, '1234'), true);
  assert.equal(await demo.verify(PHONE, '4321'), false);
});
