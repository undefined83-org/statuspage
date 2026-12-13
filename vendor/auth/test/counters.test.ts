import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AUTH_RESPONSE_HEADERS, AuthError, authCounters, countersResponse, loginFlow,
  memoryAttemptLimiter, memoryPasswordStore, memorySessionStore, passwordAccounts,
  pendingIdentity, sealedSession, serverSessions, sign,
  type AuthCounters, type AuthCounterName, type Identity, type Provider,
} from '../src/index.ts';
import { pair, req } from './helpers.ts';

const secret = 's'.repeat(40);
const password = 'a private password';
const identity: Identity = { issuer: 'https://private-idp.example', subject: 'private-subject', username: 'private-user', email: 'private-email@example.com', name: 'Private Person' };
const provider: Provider = {
  id: 'private-provider', issuer: identity.issuer, usesNonce: false,
  authorizationUrl: ({ state }) => `https://private-idp.example/authorize?state=${state}`,
  exchangeCode: async () => ({ accessToken: 'private-access-token', refreshToken: 'private-refresh-token' }),
  refresh: async () => ({ accessToken: 'private-access-token' }),
  identify: async () => identity,
};
const flowOptions = { provider, secret, publicUrl: 'https://private-product.example', callbackPath: '/private-callback', cookieName: 'private-flow' };

function callback(flow: ReturnType<typeof loginFlow>) {
  const started = flow.start({ returnTo: '/private-return-path', data: { email: identity.email! } });
  const state = new URL(started.location).searchParams.get('state')!;
  return { request: req({ cookie: pair(started.setCookie) }), url: `/private-callback?state=${state}&code=private-code` };
}

const failure = (code: string) => (error: unknown) => error instanceof AuthError && error.code === code;

test('snapshot has a fixed ISO creation time, sorted observed keys and detached counts', () => {
  let calls = 0;
  const counters = authCounters({ now: () => { calls++; return 1_000; } });
  assert.deepEqual(counters.snapshot(), { since: '1970-01-01T00:00:01.000Z', counts: {} });
  counters.count('session.valid');
  counters.count('login.start');
  counters.count('session.valid');
  const snapshot = counters.snapshot();
  assert.deepEqual(snapshot, { since: '1970-01-01T00:00:01.000Z', counts: { 'login.start': 1, 'session.valid': 2 } });
  assert.deepEqual(Object.keys(snapshot.counts), ['login.start', 'session.valid']);
  snapshot.counts['session.valid'] = 500;
  assert.equal(counters.snapshot().counts['session.valid'], 2);
  assert.equal(calls, 1);
  assert.deepEqual(authCounters().snapshot().counts, {}, 'instances do not share counts');
  assert.ok(Number.isFinite(Date.parse(authCounters().snapshot().since)));
  for (const bad of ['private-email@example.com', '__proto__', 'constructor', 'login.callback.private-token']) {
    counters.count(bad as AuthCounterName);
  }
  assert.deepEqual(Object.keys(counters.snapshot().counts), ['login.start', 'session.valid']);
});

test('countersResponse uses AuthResponse JSON, optional revision and all no-store headers', () => {
  const counters = authCounters({ now: () => 0 });
  counters.count('session.valid');
  for (const options of [{}, { revision: 'deploy-123' }, { revision: '' }]) {
    const response = countersResponse(counters, options);
    assert.equal(response.status, 200);
    const headers = Object.fromEntries(response.headers);
    assert.equal(headers['content-type'], 'application/json');
    for (const [name, value] of Object.entries(AUTH_RESPONSE_HEADERS)) assert.equal(headers[name], value);
    assert.equal(headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(response.body!), { ...counters.snapshot(), ...options });
  }
});

test('login counts successful starts and callbacks, local refusals and every provider AuthError', async () => {
  const counters = authCounters();
  let clock = 1_000;
  const flow = loginFlow({ ...flowOptions, counters, now: () => clock });
  const input = callback(flow);
  assert.deepEqual((await flow.callback(input.request, input.url)).identity, identity);
  await assert.rejects(flow.callback(req(), input.url), failure('invalid_login_state'));
  await assert.rejects(flow.callback(input.request, input.url + '&error=access_denied'), failure('provider_denied'));
  await assert.rejects(flow.callback(input.request, input.url + '&error=private-provider-message'), failure('provider_error'));
  clock += 600_000;
  await assert.rejects(flow.callback(input.request, input.url), failure('login_expired'));
  const expected: Record<string, number> = {
    'login.start': 1, 'login.callback.success': 1, 'login.callback.invalid_login_state': 1,
    'login.callback.provider_denied': 1, 'login.callback.provider_error': 1, 'login.callback.login_expired': 1,
  };
  for (const code of ['login_failed', 'provider_unavailable', 'provider_response_invalid', 'id_token_missing', 'id_token_invalid', 'invalid_token', 'provider_cannot_identify']) {
    const error = new AuthError(401, code);
    // Exercise both provider stages; the flow observes errors without changing them.
    for (const stage of ['exchangeCode', 'identify'] as const) {
      const failing = loginFlow({ ...flowOptions, counters, provider: { ...provider, [stage]: async () => { throw error; } } });
      const attempt = callback(failing);
      await assert.rejects(failing.callback(attempt.request, attempt.url), err => err === error);
    }
    expected[`login.callback.${code}`] = 2;
    expected['login.start']! += 2;
  }
  assert.deepEqual(counters.snapshot().counts, expected);
});

test('server sessions count issuance, read outcomes, rotation and successful revoke calls', async () => {
  const counters = authCounters();
  let clock = 1_000;
  const store = memorySessionStore<Identity>();
  const sessions = serverSessions({ cookieName: 'private-session', secret, store, idleSeconds: 60, absoluteSeconds: 120, counters, now: () => clock });
  assert.equal(await sessions.read(req()), null);
  assert.equal(await sessions.read(req({ cookie: 'private-session=private-token' })), null);
  assert.equal(await sessions.read(req({ cookie: `private-session=${sign(secret, 'x'.repeat(43))}` })), null);
  const issued = await sessions.create(identity);
  const request = req({ cookie: pair(issued.setCookie) });
  assert.deepEqual((await sessions.read(request))?.data, identity);
  clock += 60_000;
  assert.equal(await sessions.read(request), null, 'idle expiry');
  const next = await sessions.create(identity);
  const nextRequest = req({ cookie: pair(next.setCookie) });
  await sessions.revoke(nextRequest);
  assert.equal(await sessions.read(nextRequest), null);
  const rotated = await sessions.rotate(nextRequest, identity);
  assert.deepEqual((await sessions.read(req({ cookie: pair(rotated.setCookie) })))?.data, identity);
  await sessions.revoke(req());
  await sessions.revoke(req({ cookie: 'private-session=bad' }));
  assert.deepEqual(counters.snapshot().counts, {
    'session.issued': 3, 'session.valid': 2, 'session.missing': 1, 'session.invalid': 2,
    'session.expired': 1, 'session.revoked': 1, 'session.revoke.success': 2,
  });
  // A store failure is neither a read refusal nor a successful sign-out/issuance.
  const before = counters.snapshot();
  const error = new Error('private-store-error');
  store.create = store.get = store.revoke = async () => { throw error; };
  await assert.rejects(sessions.create(identity), err => err === error);
  await assert.rejects(sessions.read(request), err => err === error);
  await assert.rejects(sessions.revoke(request), err => err === error);
  assert.deepEqual(counters.snapshot(), before);
});

test('server session counts follow successful touches, absolute expiry and store failures', async () => {
  const counters = authCounters();
  let clock = 1_000;
  const store = memorySessionStore();
  const sessions = serverSessions({ cookieName: 's', secret, store, counters, idleSeconds: 60, absoluteSeconds: 90, touchIntervalSeconds: 30, now: () => clock });
  const issued = await sessions.create(identity);
  const request = req({ cookie: pair(issued.setCookie) });
  clock += 30_000;
  assert.equal((await sessions.read(request))?.lastSeenAt, clock);
  const error = new Error('private-touch-failure');
  const touch = store.touch;
  store.touch = async () => { throw error; };
  clock += 30_000;
  await assert.rejects(sessions.read(request), err => err === error);
  assert.deepEqual(counters.snapshot().counts, { 'session.issued': 1, 'session.valid': 1 });
  store.touch = touch;
  await sessions.read(request);
  clock = issued.session.createdAt + 90_000;
  assert.equal(await sessions.read(request), null, 'absolute expiry despite a recent touch');
  assert.deepEqual(counters.snapshot().counts, { 'session.issued': 1, 'session.valid': 2, 'session.expired': 1 });
});

test('sealed sessions count each issue/cookie and each open/read once, including legacy and invalid shapes', () => {
  const counters = authCounters();
  const options = { cookieName: 'private-sealed', secret, label: 'product/session', counters, now: () => 1_000 };
  const session = sealedSession<{ identity?: Identity; expires: number }>(options);
  const value = { identity, expires: 2_000 };
  const raw = session.seal(value);
  assert.deepEqual(counters.snapshot().counts, {}, 'seal alone does not issue a cookie');
  assert.deepEqual(session.open(raw), value);
  const cookie = session.cookie(raw, 60);
  assert.deepEqual(session.read(req({ cookie: pair(cookie) })), value);
  session.issue(value, 60);
  assert.equal(session.open(null), null);
  assert.equal(session.read(req()), null);
  assert.equal(session.open('private-token'), null);
  assert.equal(session.open('x'.repeat(12_001)), null);
  assert.equal(session.open(session.seal({ expires: 1_000 })), null);
  // Authenticated but unusable payloads remain invalid rather than expired.
  for (const value of [null, [], {}, { expires: 'private-value' }]) {
    const other = sealedSession({ ...options });
    const bad = other.seal(value as { expires: number });
    assert.equal(session.open(bad), null);
  }
  const legacy = sealedSession({ cookieName: options.cookieName, secret });
  const migrating = sealedSession({ ...options, acceptUnlabeled: true });
  assert.deepEqual(migrating.open(legacy.seal(value)), value);
  assert.deepEqual(counters.snapshot().counts, {
    'session.issued': 2, 'session.valid': 3, 'session.missing': 2, 'session.invalid': 6, 'session.expired': 1,
  });
});

test('password counters cover all successful operations, aliases and all SDK error codes', async () => {
  const counters = authCounters();
  const store = memoryPasswordStore();
  const accounts = passwordAccounts({ store, ln: 10, counters });
  const input = { username: 'private-user', password };
  const signed = await accounts.signUp(input);
  await accounts.addPasswordMethod({ ...input, username: 'another-private-user' });
  assert.equal(accounts.addPasswordMethod, accounts.signUp);
  await accounts.signIn(input);
  await accounts.recover({ username: input.username, key: signed.recoveryKey, newPassword: password });
  await accounts.changePassword({ accountId: signed.account.id, currentPassword: password, newPassword: password });
  await accounts.setPassword({ accountId: signed.account.id, newPassword: password });
  await accounts.regenerateRecoveryKey(signed.account.id);
  for (const [credentials, code] of [
    [{ ...input, username: 'private-email@example.com' }, 'username_invalid'],
    [input, 'username_taken'],
    [{ ...input, password: 'short' }, 'password_too_short'],
    [{ ...input, password: 'x'.repeat(257) }, 'password_too_long'],
  ] as const) await assert.rejects(accounts.signUp(credentials), failure(code));
  await assert.rejects(accounts.signIn({ ...input, password: 'wrong' }), failure('invalid_credentials'));
  const limited = passwordAccounts({ store, ln: 10, counters, limiter: memoryAttemptLimiter(), maxAttempts: 1 });
  await assert.rejects(limited.signIn({ ...input, password: 'wrong' }), failure('invalid_credentials'));
  await assert.rejects(limited.signIn(input), failure('too_many_attempts'));
  store.update = async () => false;
  await assert.rejects(accounts.setPassword({ accountId: signed.account.id, newPassword: password }), failure('credentials_changed'));
  assert.deepEqual(counters.snapshot().counts, {
    'password.signup.success': 2, 'password.signin.success': 1, 'password.recover.success': 1,
    'password.change.success': 1, 'password.set.success': 1, 'password.recovery_key.success': 1,
    'password.username_invalid': 1, 'password.username_taken': 1, 'password.password_too_short': 1,
    'password.password_too_long': 1, 'password.invalid_credentials': 2,
    'password.too_many_attempts': 1, 'password.credentials_changed': 1,
  });
});

test('pending counters record issuance and read attempts without counting internal sessions', () => {
  const counters = authCounters();
  const pending = pendingIdentity({ cookieName: 'private-pending', secret, counters });
  const cookie = pending.issue(identity);
  assert.deepEqual(pending.read(req({ cookie: pair(cookie) })), identity);
  assert.equal(pending.read(req()), null);
  assert.equal(pending.read(req({ cookie: 'private-pending=private-token' })), null);
  assert.deepEqual(counters.snapshot().counts, { 'pending.issued': 1, 'pending.read': 3 });
});

// Reuse the same journeys with throwing, rejecting and absent telemetry.
async function journey(counters?: AuthCounters) {
  const option = counters ? { counters } : {};
  const flow = loginFlow({ ...flowOptions, ...option });
  const attempt = callback(flow);
  const result = await flow.callback(attempt.request, attempt.url);
  await assert.rejects(flow.callback(req(), attempt.url), failure('invalid_login_state'));
  const sessions = serverSessions({ cookieName: 'private-session', secret, store: memorySessionStore(), idleSeconds: 60, absoluteSeconds: 600, ...option });
  const issued = await sessions.create(result.identity);
  const request = req({ cookie: pair(issued.setCookie) });
  assert.ok(await sessions.read(request));
  await sessions.revoke(request);
  assert.equal(await sessions.read(request), null);
  const sealed = sealedSession({ cookieName: 'private-sealed', secret, ...option });
  sealed.read(req({ cookie: pair(sealed.issue({ ...identity, expires: Date.now() + 60_000 }, 60)) }));
  sealed.open('private-invalid-token');
  const accounts = passwordAccounts({ store: memoryPasswordStore(), ln: 10, ...option });
  const signed = await accounts.signUp({ username: 'private-user', password });
  await accounts.signIn({ username: signed.account.username, password, clientKey: 'private-client-key' });
  await assert.rejects(accounts.signIn({ username: 'private-user', password: 'wrong' }), failure('invalid_credentials'));
  const pending = pendingIdentity({ cookieName: 'private-pending', secret, ...option });
  assert.deepEqual(pending.read(req({ cookie: pair(pending.issue(identity)) })), identity);
  return { issued, signed, attempt };
}

test('no counting without the option, and sink failures never change success or failure', async t => {
  const count = t.mock.method(Map.prototype, 'set');
  await journey();
  // No hidden global counters: count() is the only place the collector mutates its Map.
  assert.equal(count.mock.calls.filter(call => /^(login\.|session\.|password\.|pending\.)/.test(String(call.arguments[0]))).length, 0);
  count.mock.restore();
  const snapshot = () => ({ since: '', counts: {} });
  await journey({ count() { throw new Error('sink is down'); }, snapshot });
  await journey({ async count() { throw new Error('async sink is down'); }, snapshot });
});

test('all flows keep identities, usernames, emails, ids, tokens, URLs and paths out of names, even in AuthErrors', async () => {
  const counters = authCounters();
  const names: string[] = [];
  const sink: AuthCounters = { snapshot: counters.snapshot, count(name) { names.push(name); counters.count(name); } };
  const { issued, signed, attempt } = await journey(sink);
  const privateValues = [
    ...Object.values(identity), password, signed.account.id, signed.account.passwordHash,
    signed.recoveryKey, issued.session.id, issued.setCookie, pair(issued.setCookie),
    attempt.url, 'private-access-token', 'private-refresh-token', 'private-code',
    'private-client-key', '/private-return-path', '/private-callback',
  ];
  for (const code of [...privateValues, 'success', 'signup.success']) {
    const error = new AuthError(401, code);
    const badFlow = loginFlow({ ...flowOptions, counters: sink, provider: { ...provider, exchangeCode: async () => { throw error; } } });
    const input = callback(badFlow);
    await assert.rejects(badFlow.callback(input.request, input.url), err => err === error);
    const store = memoryPasswordStore();
    store.findByUsername = async () => { throw error; };
    await assert.rejects(passwordAccounts({ store, ln: 10, counters: sink }).signIn({ username: 'private-user', password }), err => err === error);
  }
  for (const name of names) {
    for (const value of privateValues) assert.equal(name.includes(value), false, `${name} contains private input`);
    assert.match(name, /^(login|session|password|pending)\.[a-z_.]+$/);
  }
  assert.equal(counters.snapshot().counts['login.callback.success'], 1, 'unknown errors cannot masquerade as success');
  assert.equal(counters.snapshot().counts['password.signup.success'], 1);
});
