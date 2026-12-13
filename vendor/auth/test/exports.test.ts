import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import * as auth from '../src/index.ts';

// Products import the shared cases through the package's exports, so they must resolve by name.
test('shared cases and package.json are exported', async () => {
  const require = createRequire(import.meta.url);
  const cases = await import('@undefined83/auth/spec/cases/return-to.json', { with: { type: 'json' } });
  assert.ok(Array.isArray(cases.default.cases));
  assert.equal(require('@undefined83/auth/package.json').name, '@undefined83/auth');
});

test('password account helpers are exported', () => {
  assert.equal(auth.PASSWORD_ISSUER, 'urn:undefined83:password');
  for (const name of ['hashPassword', 'verifyPassword', 'needsRehash', 'passwordAccounts', 'memoryPasswordStore', 'memoryAttemptLimiter', 'pendingIdentity'] as const) {
    assert.equal(typeof auth[name], 'function', name);
  }
  const store: auth.PasswordStore = auth.memoryPasswordStore();
  const limiter: auth.AttemptLimiter = auth.memoryAttemptLimiter();
  const options: auth.PasswordAccountOptions = { store, limiter };
  assert.equal(typeof auth.passwordAccounts(options).signUp, 'function');
});
