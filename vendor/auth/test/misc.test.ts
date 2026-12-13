import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { AuthError, isHandoffChallenge, json, mobileHandoff, redirect, singleFlight, toWebResponse, type HandoffStore } from '../src/index.ts';

test('singleFlight shares one call, reuses success for the hold window, forgets failures', async () => {
  let clock = 0;
  const run = singleFlight<string>({ holdMs: 30_000, now: () => clock });
  let calls = 0;
  const task = async () => { calls++; return `r${calls}`; };
  const [a, b] = await Promise.all([run('k', task), run('k', task)]);
  assert.equal(a, 'r1');
  assert.equal(b, 'r1');
  clock = 29_000;
  assert.equal(await run('k', task), 'r1', 'held after success');
  clock = 31_000;
  assert.equal(await run('k', task), 'r2', 'released after hold');
  await assert.rejects(run('f', async () => { throw new Error('boom'); }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await run('f', async () => 'ok'), 'ok', 'failure not cached');
});

function memoryHandoff(now = () => Date.now()): HandoffStore {
  const rows = new Map<string, { challenge: string; value: string; expires: number; used: boolean }>();
  return {
    async put(codeHash, challenge, value, ttl) { rows.set(codeHash, { challenge, value, expires: now() + ttl * 1000, used: false }); },
    async take(codeHash, verifierHash) {
      const row = rows.get(codeHash);
      if (!row || row.used || row.challenge !== verifierHash || row.expires <= now()) return null;
      row.used = true;
      return row.value;
    },
  };
}

test('mobile hand-off: code bound to the verifier, single use', async () => {
  const handoff = mobileHandoff(memoryHandoff());
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  assert.ok(isHandoffChallenge(challenge));
  const code = await handoff.issue(challenge, 'sealed-session');
  await assert.rejects(handoff.redeem(code, 'w'.repeat(43)), (e: unknown) => e instanceof AuthError && e.code === 'mobile_code_expired_or_used');
  assert.equal(await handoff.redeem(code, verifier), 'sealed-session');
  await assert.rejects(handoff.redeem(code, verifier), (e: unknown) => e instanceof AuthError && e.status === 401);
  await assert.rejects(handoff.redeem('short', verifier), (e: unknown) => e instanceof AuthError && e.code === 'invalid_mobile_code');
  await assert.rejects(handoff.issue('bad challenge', 'x'), (e: unknown) => e instanceof AuthError && e.code === 'invalid_mobile_challenge');
});

test('responses carry the auth headers and every Set-Cookie', async () => {
  const response = toWebResponse(redirect('/', ['a=1; Path=/', 'b=2; Path=/']));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.deepEqual(response.headers.getSetCookie(), ['a=1; Path=/', 'b=2; Path=/']);
  const body = toWebResponse(json(200, { ok: true }));
  assert.equal(await body.text(), '{"ok":true}');
  assert.equal(body.headers.get('x-content-type-options'), 'nosniff');
});
