import './test/env.js';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { checkConfig, config } from './config.js';

const quiet = { ...console, warn: () => {} };
const original = { ...config };

// A production setup with nothing wrong except, in each test, the JWT secret.
beforeEach(() => {
  Object.assign(config, {
    isProduction: true,
    databaseUrl: 'postgres://db.example/app',
    demoMode: true,
    paymentsDemoMode: true,
    authDemoMode: false,
    msg91: { authKey: 'k', templateId: 't' },
  });
});
afterEach(() => {
  Object.assign(config, original);
});

const check = (secret: string) => {
  config.jwtSecret = secret;
  return () => checkConfig(quiet);
};

test('production refuses an empty JWT_SECRET', () => {
  assert.throws(check(''), /JWT_SECRET is empty/);
  assert.throws(check('   '), /JWT_SECRET is empty/);
});

test('production refuses the JWT_SECRET values published in this repo', () => {
  assert.throws(check('change-me'), /JWT_SECRET is a published default/);
  assert.throws(check('local-marketplace-demo-secret'), /JWT_SECRET is a published default/);
});

test('production refuses a JWT_SECRET shorter than 32 characters and accepts 32', () => {
  assert.throws(check('x'.repeat(31)), /JWT_SECRET is shorter than 32 characters/);
  assert.doesNotThrow(check('x'.repeat(32)));
});

test('development still starts with the sample JWT_SECRET', () => {
  config.isProduction = false;
  assert.doesNotThrow(check('change-me'));
});
