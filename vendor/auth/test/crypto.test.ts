import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { safeEqual, sealer, sign, unsign } from '../src/index.ts';

const secret = 'x'.repeat(40);

// NextAO's seal/read as they exist in packages/control-plane/browser-auth.js before the SDK.
const nextaoKey = createHash('sha256').update(secret).digest();
function nextaoSeal(value: unknown): string {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', nextaoKey, iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
}
function nextaoOpen(value: string): unknown {
  const bytes = Buffer.from(value, 'base64url'), cipher = createDecipheriv('aes-256-gcm', nextaoKey, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString());
}

test('sealer reads cookies NextAO sealed, and NextAO reads the SDK’s', () => {
  const box = sealer(secret);
  const value = { token: 'glat', refreshToken: 'glrt', accessExpires: 1, expires: 2 };
  assert.deepEqual(box.open(nextaoSeal(value)), value);
  assert.deepEqual(nextaoOpen(box.seal(value)), value);
});

test('sealer refuses tampering, wrong keys and junk', () => {
  const box = sealer(secret);
  const sealed = box.seal({ a: 1 });
  const bytes = Buffer.from(sealed, 'base64url');
  bytes[bytes.length - 1]! ^= 1;
  assert.equal(box.open(bytes.toString('base64url')), null);
  assert.equal(sealer('y'.repeat(40)).open(sealed), null);
  assert.equal(box.open(sealed + 'x'), null);
  assert.equal(box.open('not-base64!'), null);
  assert.equal(box.open(''), null);
});

test('labeled sealing uses HKDF-SHA256 and keeps the iv | tag | ciphertext format', () => {
  const value = { a: 1 };
  const box = sealer(secret, 'app/session');
  const sealed = box.seal(value);
  assert.deepEqual(sealer(secret, 'app/session').open(sealed), value);
  assert.equal(sealer(secret, 'app/flow').open(sealed), null);
  assert.equal(sealer(secret).open(sealed), null);
  assert.equal(box.open(nextaoSeal(value)), null);
  const bytes = Buffer.from(sealed, 'base64url');
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'undefined83-auth/seal:app/session', 32));
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(12, 28));
  assert.deepEqual(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString()), value);
});

test('sealing labels follow capability label rules', () => {
  for (const label of ['', 'Upper', 'has space', '/leading', 'a'.repeat(65)]) {
    assert.throws(() => sealer(secret, label), TypeError);
  }
  for (const label of ['a', 'app/session_v1.0-test', 'a'.repeat(64)]) assert.ok(sealer(secret, label));
});

test('sign and unsign', () => {
  const signed = sign(secret, 'abc');
  assert.equal(unsign(secret, signed), 'abc');
  assert.equal(unsign(secret, signed.slice(0, -1) + (signed.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(unsign('z'.repeat(40), signed), null);
  assert.equal(unsign(secret, 'nodot'), null);
});

test('safeEqual', () => {
  assert.equal(safeEqual('a', 'a'), true);
  assert.equal(safeEqual('a', 'b'), false);
  assert.equal(safeEqual('a', 'aa'), false);
});
