import { existsSync } from 'node:fs';

// Load backend/.env if present (Node's built-in loader; real env vars win).
if (existsSync('.env')) process.loadEnvFile('.env');

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' ? Number(v) : d);
const bool = (v: string | undefined, d: boolean) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()));

const isProduction = process.env.NODE_ENV === 'production';

export const config = {
  isProduction,
  port: num(process.env.PORT, 4000),

  // postgres://user:pass@host:5432/db for real Postgres.
  // pglite:memory or pglite:./.pglite for embedded Postgres (tests / no-install dev).
  databaseUrl: process.env.DATABASE_URL ?? '',
  // Apply pending migrations at startup. Off by default in production, where
  // migrations should run as a deploy step (`npm run db:migrate`).
  autoMigrate: bool(process.env.DB_AUTO_MIGRATE, !isProduction),

  jwtSecret: process.env.JWT_SECRET ?? 'local-marketplace-demo-secret',

  // ---- demo switches: each defaults ON outside production, OFF in production ----

  /** DISPATCH_MODE=riders: our own riders with the rider app, instead of simulated riders or an outside fleet. */
  riderApp: process.env.DISPATCH_MODE === 'riders',
  /** A rider sees jobs from shops within this distance. */
  riderRadiusKm: num(process.env.RIDER_RADIUS_KM, 8),
  /** Simulated riders instead of the fleet dispatch API. */
  demoMode: process.env.DISPATCH_MODE !== 'riders' && bool(process.env.DEMO_MODE, !isProduction),
  /** Mock rider speed-up (only used when demoMode is on). */
  demoSpeed: num(process.env.DEMO_SPEED, 6),
  /** Payments succeed without Razorpay. */
  paymentsDemoMode: bool(process.env.PAYMENTS_DEMO_MODE, !isProduction),
  /** Fixed OTP, no SMS. */
  authDemoMode: bool(process.env.AUTH_DEMO_MODE, !isProduction),
  demoOtp: process.env.DEMO_OTP ?? '1234',

  // ---- order timing ----
  storeResponseSeconds: num(process.env.STORE_RESPONSE_SECONDS, 120),
  deliverySlaMinutes: 30,
  /** An in-flight order with no status change for this many × the SLA is flagged for review. */
  stuckFactor: num(process.env.STUCK_FACTOR, 2),

  // ---- dispatch ----
  /** How long to wait for a rider to accept before retrying. */
  dispatchWindowSeconds: num(process.env.DISPATCH_WINDOW_SECONDS, 180),
  /** Rider requests before escalating to store, customer and ops. */
  dispatchMaxAttempts: num(process.env.DISPATCH_MAX_ATTEMPTS, 3),
  fleet: {
    apiUrl: process.env.FLEET_API_URL ?? '',
    apiKey: process.env.FLEET_API_KEY ?? '',
    webhookSecret: process.env.FLEET_WEBHOOK_SECRET ?? '',
    /** 'webhook' = the fleet pushes rider locations; 'poll' = we call getDriverLocation. */
    locationMode: (process.env.FLEET_LOCATION_MODE ?? 'webhook') as 'webhook' | 'poll',
    publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'http://localhost:4000',
  },

  // ---- payments ----
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID ?? '',
    keySecret: process.env.RAZORPAY_KEY_SECRET ?? '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET ?? '',
  },
  /** Unpaid checkouts release their reserved stock after this long. */
  checkoutTtlMinutes: num(process.env.CHECKOUT_TTL_MINUTES, 15),

  // ---- SMS OTP ----
  msg91: {
    authKey: process.env.MSG91_AUTH_KEY ?? '',
    templateId: process.env.MSG91_OTP_TEMPLATE_ID ?? '',
  },
  otpTtlSeconds: 300,
  otpMaxAttempts: 5,
  otpResendSeconds: 30,
  otpMaxPerHour: 5,

  // ---- ops ----
  opsApiKey: process.env.OPS_API_KEY ?? '',

  // Pricing (rupees)
  deliveryFee: 30,
  freeDeliveryAbove: 999,
  platformFee: 5,

  corsOrigins: (process.env.CORS_ORIGINS ?? 'http://localhost:5180,http://localhost:3000').split(','),
};

/** Secrets that are published in this repo, so anyone could sign a token with them. */
const PUBLIC_SECRETS = ['local-marketplace-demo-secret', 'change-me'];
const MIN_SECRET_LENGTH = 32;

/** Why a JWT secret is not safe for production, or null when it is fine. */
function jwtSecretProblem(secret: string): string | null {
  const s = secret.trim();
  if (!s) return 'JWT_SECRET is empty';
  if (PUBLIC_SECRETS.includes(s)) return 'JWT_SECRET is a published default';
  if (s.length < MIN_SECRET_LENGTH) return `JWT_SECRET is shorter than ${MIN_SECRET_LENGTH} characters`;
  return null;
}

/** Refuse unsafe production configs; warn about demo switches elsewhere. */
export function checkConfig(log = console) {
  const problems: string[] = [];
  if (!config.databaseUrl) problems.push('DATABASE_URL is not set');
  if (config.isProduction) {
    if (config.authDemoMode) problems.push('AUTH_DEMO_MODE is on: anyone could log in with the fixed OTP');
    const jwtProblem = jwtSecretProblem(config.jwtSecret);
    if (jwtProblem) problems.push(jwtProblem);
    if (config.databaseUrl.startsWith('pglite:')) problems.push('PGlite is for tests and local dev only');
  }
  if (!config.paymentsDemoMode && (!config.razorpay.keyId || !config.razorpay.keySecret)) {
    problems.push('PAYMENTS_DEMO_MODE is off but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are missing');
  }
  if (!config.authDemoMode && (!config.msg91.authKey || !config.msg91.templateId)) {
    problems.push('AUTH_DEMO_MODE is off but MSG91_AUTH_KEY / MSG91_OTP_TEMPLATE_ID are missing');
  }
  if (!config.demoMode && !config.riderApp && (!config.fleet.apiUrl || !config.fleet.apiKey || !config.fleet.webhookSecret)) {
    problems.push('DEMO_MODE is off but FLEET_API_URL / FLEET_API_KEY / FLEET_WEBHOOK_SECRET are missing');
  }
  if (problems.length) throw new Error(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);

  const on = [
    config.demoMode && 'DEMO_MODE (simulated riders)',
    config.paymentsDemoMode && 'PAYMENTS_DEMO_MODE (no real charges)',
    config.authDemoMode && `AUTH_DEMO_MODE (OTP is always ${config.demoOtp})`,
  ].filter(Boolean);
  if (on.length) log.warn(`[config] demo switches on: ${on.join(', ')}`);
  if (config.isProduction && on.length) log.warn('[config] demo switches are on in production — this is not a live deployment');
}
