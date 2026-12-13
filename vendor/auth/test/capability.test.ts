import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityTokens } from '../src/index.ts';

type Pass = { projectId: string; userId: string };
const isPass = (c: unknown): c is Pass =>
  typeof c === 'object' && c !== null && typeof (c as Pass).projectId === 'string' && typeof (c as Pass).userId === 'string' && Object.keys(c).length === 2;

test('capability tokens: issue, read, expiry, tamper, label separation, typed claims', () => {
  let clock = 1_000;
  const passes = capabilityTokens({ secret: 's'.repeat(32), label: 'open-design/frame-pass', ttlSeconds: 3600, validate: isPass, now: () => clock });
  const token = passes.issue({ projectId: 'p1', userId: 'u1' });
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(passes.read(token), { projectId: 'p1', userId: 'u1', exp: 1_000 + 3_600_000 });

  const [payload, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ projectId: 'p2', userId: 'u1', exp: 9e15 })).toString('base64url');
  assert.equal(passes.read(`${forged}.${sig}`), null, 'altered claims');
  assert.equal(passes.read(`${payload}.${sig!.slice(0, -1)}${sig!.endsWith('A') ? 'B' : 'A'}`), null, 'altered signature');
  assert.equal(passes.read(`${payload}x.${sig}`), null, 'non-canonical');
  assert.equal(passes.read(''), null);
  assert.equal(passes.read(null), null);

  const other = capabilityTokens({ secret: 's'.repeat(32), label: 'observatory/hosted-browser', ttlSeconds: 3600, validate: isPass, now: () => clock });
  assert.equal(other.read(token), null, 'another label is another key');

  const loose = capabilityTokens({ secret: 's'.repeat(32), label: 'open-design/frame-pass', ttlSeconds: 3600, validate: (c): c is Record<string, unknown> => typeof c === 'object' && c !== null, now: () => clock });
  const extra = loose.issue({ projectId: 'p1', userId: 'u1', admin: true });
  assert.equal(passes.read(extra), null, 'claims the validator rejects');

  const stringExp = Buffer.from(JSON.stringify({ projectId: 'p1', userId: 'u1', exp: '99999999999999' })).toString('base64url');
  const { sign } = require_sign();
  assert.equal(passes.read(sign(stringExp)), null, 'exp must be a number');

  clock += 3_600_000;
  assert.equal(passes.read(token), null, 'expired');
  assert.throws(() => passes.issue({ projectId: 1 } as never));
  assert.throws(() => capabilityTokens({ secret: 'short', label: 'x', ttlSeconds: 1, validate: isPass }));
  assert.throws(() => capabilityTokens({ secret: 's'.repeat(32), label: 'Bad Label', ttlSeconds: 1, validate: isPass }));

  function require_sign() {
    // Sign with the same derived key the helper uses, to prove the type check is what refuses it.
    return { sign: (p: string) => `${p}.${createHmac('sha256', createHmac('sha256', 's'.repeat(32)).update('undefined83-auth/capability:open-design/frame-pass').digest('base64url')).update(p).digest('base64url')}` };
  }
});
import { createHmac } from 'node:crypto';
