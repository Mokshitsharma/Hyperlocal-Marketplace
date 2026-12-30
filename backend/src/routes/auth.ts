import { Router } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { signToken } from '../auth.js';
import { config } from '../config.js';
import { db, schema } from '../db/index.js';
import { OtpError } from '../services/otp.js';
import { services } from '../services/registry.js';

export const authRouter = Router();

const phone = z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number');
const role = z.enum(['customer', 'store', 'rider']);

async function storeByPhone(p: string) {
  const [s] = await db.select().from(schema.stores).where(eq(schema.stores.owner_contact, p));
  return s;
}

async function riderByPhone(p: string) {
  const [r] = await db.select().from(schema.drivers).where(and(eq(schema.drivers.phone, p), eq(schema.drivers.app_access, true)));
  return r;
}

authRouter.post('/otp/send', async (req, res) => {
  const body = z.object({ phone, role }).parse(req.body);
  if (body.role === 'store' && !(await storeByPhone(body.phone))) {
    throw new OtpError('No store is registered with this number. Contact our ops team to onboard.', 404);
  }
  if (body.role === 'rider' && !(await riderByPhone(body.phone))) {
    throw new OtpError('No rider is registered with this number. Contact our ops team to join.', 404);
  }
  const otp = services().otp;
  await otp.send(body.phone);
  res.json({ sent: true, length: otp.length, ...(otp.demo ? { demo_otp: config.demoOtp } : {}) });
});

authRouter.post('/otp/verify', async (req, res) => {
  const body = z.object({ phone, role, code: z.string().regex(/^\d{4,8}$/, 'Enter the OTP') }).parse(req.body);
  const otp = services().otp;
  if (!(await otp.verify(body.phone, body.code))) {
    throw new OtpError(otp.demo ? `That OTP is incorrect. For the demo, use ${config.demoOtp}.` : 'That OTP is incorrect.', 401);
  }

  if (body.role === 'store') {
    const store = await storeByPhone(body.phone);
    if (!store) throw new OtpError('No store is registered with this number', 404);
    return res.json({ token: signToken({ sub: store.id, role: 'store' }), store });
  }

  if (body.role === 'rider') {
    const rider = await riderByPhone(body.phone);
    if (!rider) throw new OtpError('No rider is registered with this number', 404);
    return res.json({ token: signToken({ sub: rider.id, role: 'rider' }) });
  }

  const [customer] = await db
    .insert(schema.customers)
    .values({ phone: body.phone })
    .onConflictDoUpdate({ target: schema.customers.phone, set: { phone: body.phone } })
    .returning();
  res.json({ token: signToken({ sub: customer.id, role: 'customer' }) });
});
