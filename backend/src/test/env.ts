// Imported first by every test file, before anything reads config.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'pglite:memory';
process.env.DB_AUTO_MIGRATE = 'false';
process.env.DEMO_MODE ??= 'true';
process.env.DEMO_SPEED ??= '6';
process.env.PAYMENTS_DEMO_MODE ??= 'true';
process.env.AUTH_DEMO_MODE ??= 'true';
process.env.JWT_SECRET = 'test-secret';
process.env.FLEET_WEBHOOK_SECRET = 'fleet-test-secret';
process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'rzp_webhook_secret';
process.env.OPS_API_KEY = 'ops-test-key';
process.env.DISPATCH_MAX_ATTEMPTS = '2';
