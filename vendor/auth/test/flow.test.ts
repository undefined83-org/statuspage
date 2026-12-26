import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AuthError, github, gitlab, loginFlow, oidc, sealedSession, sealer, sha256 } from '../src/index.ts';
import { fakeFetch, jsonResponse, pair, req } from './helpers.ts';

const GL = 'https://gitlab.com';
const publicUrl = 'https://app.example.test';
const secret = 's'.repeat(40);

function gitlabFlow(routes: Parameters<typeof fakeFetch>[0], scopes = ['read_user'], now?: () => number) {
  const fake = fakeFetch(routes);
  const provider = gitlab({ clientId: 'cid', clientSecret: 'csecret', scopes, fetch: fake.fetcher });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/auth/callback', cookieName: '__Host-app-login', secret, ...(now ? { now } : {}) });
  return { flow, calls: fake.calls };
}

function begin(flow: ReturnType<typeof loginFlow>, input?: Parameters<ReturnType<typeof loginFlow>['start']>[0]) {
  const started = flow.start(input);
  const location = new URL(started.location);
  return { started, location, state: location.searchParams.get('state')!, cookie: pair(started.setCookie) };
}

const tokenOk = () => jsonResponse({ access_token: 'glat', refresh_token: 'glrt', expires_in: 7200, token_type: 'Bearer' });

test('start builds a PKCE S256 authorization request with a fixed redirect_uri', () => {
  const { flow } = gitlabFlow({});
  const { started, location } = begin(flow);
  assert.equal(location.origin + location.pathname, `${GL}/oauth/authorize`);
  const p = location.searchParams;
  assert.equal(p.get('client_id'), 'cid');
  assert.equal(p.get('redirect_uri'), `${publicUrl}/auth/callback`);
  assert.equal(p.get('response_type'), 'code');
  assert.equal(p.get('scope'), 'read_user');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.match(p.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(p.get('state')!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(p.get('nonce'), null);
  assert.equal(p.has('client_secret'), false);
  assert.match(started.setCookie, /^__Host-app-login=[A-Za-z0-9_-]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
});

test('callback exchanges the code with the verifier, identifies the user, and returns the safe returnTo', async () => {
  const { flow, calls } = gitlabFlow({
    [`${GL}/oauth/token`]: tokenOk,
    [`${GL}/api/v4/user`]: () => jsonResponse({ id: 34, username: 'alex.example', state: 'active' }),
  });
  const { state, cookie, location } = begin(flow, { returnTo: '/projects/1?x=2', data: { challenge: 'c' } });
  const result = await flow.callback(req({ cookie }), `/auth/callback?code=abc&state=${state}`);
  assert.deepEqual(result.identity, { issuer: GL, subject: '34', username: 'alex.example' });
  assert.equal(result.tokens.accessToken, 'glat');
  assert.equal(result.tokens.refreshToken, 'glrt');
  assert.equal(result.tokens.expiresIn, 7200);
  assert.equal(result.returnTo, '/projects/1?x=2');
  assert.deepEqual(result.data, { challenge: 'c' });
  const exchange = calls[0]!;
  assert.equal(exchange.init?.method, 'POST');
  assert.equal(exchange.init?.redirect, 'error');
  assert.equal(exchange.body!.get('grant_type'), 'authorization_code');
  assert.equal(exchange.body!.get('code'), 'abc');
  assert.equal(exchange.body!.get('redirect_uri'), `${publicUrl}/auth/callback`);
  assert.equal(exchange.body!.get('client_secret'), 'csecret');
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(exchange.body!.get('code_verifier')!).digest('base64url'), location.searchParams.get('code_challenge'));
});

test('callback can skip identification for products that authorize per request', async () => {
  const { flow, calls } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk });
  const { state, cookie } = begin(flow);
  const result = await flow.callback(req({ cookie }), `/auth/callback?code=abc&state=${state}`, { identify: false });
  assert.equal(result.identity, undefined);
  assert.equal(calls.length, 1);
});

test('new flow cookies are purpose-bound, including when their shape overlaps a session', () => {
  const { flow } = gitlabFlow({});
  const { cookie } = begin(flow);
  const raw = cookie.slice(cookie.indexOf('=') + 1);
  assert.equal(sealer(secret).open(raw), null);
  const saved = sealer(secret, 'flow').open(raw) as Record<string, unknown>;
  assert.equal(typeof saved['s'], 'string');
  const overlapping = sealer(secret, 'flow').seal({ ...saved, expires: Date.now() + 60_000 });
  const session = sealedSession({ cookieName: 's', secret, label: 'app/session', acceptUnlabeled: true });
  assert.equal(session.open(overlapping), null);
});

test('callback accepts an in-flight legacy unlabeled flow cookie', async () => {
  const clock = 1_000_000;
  const { flow, calls } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk }, ['read_user'], () => clock);
  const saved = { s: 'legacy-state', v: 'legacy-verifier', e: clock + 600_000, r: '/projects', d: { challenge: 'c' } };
  const cookie = `__Host-app-login=${sealer(secret).seal(saved)}`;
  const result = await flow.callback(req({ cookie }), '/auth/callback?code=a&state=legacy-state', { identify: false });
  assert.equal(result.tokens.accessToken, 'glat');
  assert.equal(result.returnTo, '/projects');
  assert.deepEqual(result.data, saved.d);
  assert.equal(calls[0]!.body!.get('code_verifier'), saved.v);
  const longer = `__Host-app-login=${sealer(secret).seal({ ...saved, e: clock + 600_001 })}`;
  await rejects(flow.callback(req({ cookie: longer }), '/auth/callback?code=a&state=legacy-state', { identify: false }), 400, 'invalid_login_state');
  const expired = `__Host-app-login=${sealer(secret).seal({ ...saved, e: clock })}`;
  await rejects(flow.callback(req({ cookie: expired }), '/auth/callback?code=a&state=legacy-state', { identify: false }), 400, 'login_expired');
  assert.equal(calls.length, 1);
});

test('consume makes a flow single-use before exchange, after state and expiry checks', async () => {
  let clock = 1_000_000;
  const { flow, calls } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk }, ['read_user'], () => clock);
  const { state, cookie } = begin(flow);
  const used = new Set<string>();
  let consumed = 0;
  const consume = async (stateHash: string, expiresAt: number) => {
    consumed++;
    assert.equal(stateHash, sha256(state));
    assert.equal(expiresAt, 1_600_000);
    if (used.has(stateHash)) return false;
    assert.equal(calls.length, 0, 'consume runs before exchange');
    used.add(stateHash);
    return true;
  };
  const input = { identify: false, consume };
  await rejects(flow.callback(req({ cookie }), '/auth/callback?code=a&state=wrong', input), 400, 'invalid_login_state');
  clock = 1_600_000;
  await rejects(flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`, input), 400, 'login_expired');
  assert.equal(consumed, 0);
  clock = 1_000_000;
  await flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`, input);
  await rejects(flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`, input), 400, 'invalid_login_state');
  assert.equal(consumed, 2);
  assert.equal(calls.length, 1, 'a replay never reaches the token endpoint');
});

test('unsafe returnTo values never survive the round trip', async () => {
  const { flow } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk });
  for (const unsafe of ['//evil.example', 'https://evil.example', '/auth/callback', '/x%0d%0aSet-Cookie:a=1']) {
    const { state, cookie } = begin(flow, { returnTo: unsafe });
    const result = await flow.callback(req({ cookie }), `/auth/callback?code=abc&state=${state}`, { identify: false });
    assert.equal(result.returnTo, null, unsafe);
  }
});

async function rejects(promise: Promise<unknown>, status: number, code: string) {
  await assert.rejects(promise, (error: unknown) => error instanceof AuthError && error.status === status && error.code === code);
}

test('callback refuses a missing, foreign, tampered or expired flow cookie', async () => {
  let clock = 1_000_000;
  const { flow } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk }, ['read_user'], () => clock);
  const { state, cookie } = begin(flow);
  await rejects(flow.callback(req({}), `/auth/callback?code=a&state=${state}`), 400, 'invalid_login_state');
  await rejects(flow.callback(req({ cookie: cookie + 'x' }), `/auth/callback?code=a&state=${state}`), 400, 'invalid_login_state');
  const other = begin(flow);
  await rejects(flow.callback(req({ cookie: other.cookie }), `/auth/callback?code=a&state=${state}`), 400, 'invalid_login_state');
  clock += 601_000;
  await rejects(flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`), 400, 'login_expired');
});

test('callback refuses duplicated or missing parameters, and maps a provider error', async () => {
  const { flow } = gitlabFlow({ [`${GL}/oauth/token`]: tokenOk });
  const { state, cookie } = begin(flow);
  const c = req({ cookie });
  await rejects(flow.callback(c, `/auth/callback?code=a&state=${state}&state=${state}`), 400, 'invalid_login_state');
  await rejects(flow.callback(c, `/auth/callback?code=a&code=b&state=${state}`), 400, 'invalid_login_state');
  await rejects(flow.callback(c, `/auth/callback?state=${state}`), 400, 'invalid_login_state');
  await rejects(flow.callback(c, `/auth/callback?error=access_denied&error_description=<script>&state=${state}`), 400, 'provider_denied');
  await rejects(flow.callback(c, `/auth/callback?error=redirect_uri_mismatch&state=${state}`), 400, 'provider_error');
  await rejects(flow.callback(req({}), `/auth/callback?error=access_denied`), 400, 'invalid_login_state');
});

test('token endpoint failures map to 401 or 503', async () => {
  for (const [response, status, code] of [
    [() => jsonResponse({ error: 'invalid_grant' }, 400), 401, 'login_failed'],
    [() => new Response('down', { status: 502 }), 503, 'provider_unavailable'],
    [() => { throw new TypeError('network'); }, 503, 'provider_unavailable'],
    [() => jsonResponse({ token_type: 'Bearer' }), 401, 'login_failed'],
    [() => jsonResponse({ error: 'slow_down' }, 429), 503, 'provider_unavailable'],
    [() => new Response('', { status: 408 }), 503, 'provider_unavailable'],
  ] as const) {
    const { flow } = gitlabFlow({ [`${GL}/oauth/token`]: response });
    const { state, cookie } = begin(flow);
    await rejects(flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`, { identify: false }), status, code);
  }
});

test('GitHub: an error reported with HTTP 200 is a failed login; identity is the numeric id', async () => {
  const bad = fakeFetch({ 'https://github.com/login/oauth/access_token': () => jsonResponse({ error: 'bad_verification_code' }) });
  const badFlow = loginFlow({ provider: github({ clientId: 'c', clientSecret: 's', scopes: ['read:user'], fetch: bad.fetcher }), publicUrl, callbackPath: '/auth/github/callback', cookieName: 'gh', secret });
  const b = begin(badFlow);
  await rejects(badFlow.callback(req({ cookie: b.cookie }), `/auth/github/callback?code=a&state=${b.state}`), 401, 'login_failed');

  const good = fakeFetch({
    'https://github.com/login/oauth/access_token': () => jsonResponse({ access_token: 'gho', scope: 'read:user', token_type: 'bearer' }),
    'https://api.github.com/user': (call) => {
      assert.equal(new Headers(call.init?.headers).get('authorization'), 'Bearer gho');
      return jsonResponse({ id: 583231, login: 'octocat' });
    },
  });
  const goodFlow = loginFlow({ provider: github({ clientId: 'c', clientSecret: 's', scopes: ['read:user'], fetch: good.fetcher }), publicUrl, callbackPath: '/auth/github/callback', cookieName: 'gh', secret });
  const g = begin(goodFlow);
  assert.equal(g.location.origin + g.location.pathname, 'https://github.com/login/oauth/authorize');
  const result = await goodFlow.callback(req({ cookie: g.cookie }), `/auth/github/callback?code=a&state=${g.state}`);
  assert.deepEqual(result.identity, { issuer: 'https://github.com', subject: '583231', username: 'octocat' });
});

test('OIDC: the ID token is verified against JWKS, issuer, audience and nonce', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  let claims: Record<string, unknown> = {};
  let audience: string | string[] = 'cid';
  const fake = fakeFetch({
    [`${GL}/oauth/token`]: async () => jsonResponse({
      access_token: 'glat',
      id_token: await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(GL).setAudience(audience).setSubject('34').setIssuedAt().setExpirationTime('2m').sign(privateKey),
    }),
    [`${GL}/oauth/discovery/keys`]: () => jsonResponse({ keys: [jwk] }),
  });
  const provider = gitlab({ clientId: 'cid', clientSecret: 'cs', scopes: ['openid', 'read_api'], fetch: fake.fetcher });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/auth/gitlab/callback', cookieName: 'f', secret });

  const ok = begin(flow);
  const nonce = ok.location.searchParams.get('nonce');
  assert.match(nonce!, /^[A-Za-z0-9_-]{43}$/);
  claims = { nonce, nickname: 'alex.example' };
  const result = await flow.callback(req({ cookie: ok.cookie }), `/auth/gitlab/callback?code=a&state=${ok.state}`, { identify: false });
  assert.deepEqual(result.identity, { issuer: GL, subject: '34', username: 'alex.example' });

  const wrongNonce = begin(flow);
  claims = { nonce: 'other' };
  await rejects(flow.callback(req({ cookie: wrongNonce.cookie }), `/auth/gitlab/callback?code=a&state=${wrongNonce.state}`), 401, 'id_token_invalid');

  const wrongAudience = begin(flow);
  claims = { nonce: wrongAudience.location.searchParams.get('nonce') };
  audience = 'someone-else';
  await rejects(flow.callback(req({ cookie: wrongAudience.cookie }), `/auth/gitlab/callback?code=a&state=${wrongAudience.state}`), 401, 'id_token_invalid');

  for (const [aud, azp, accepted] of [
    [['cid', 'other'], undefined, false],
    [['cid', 'other'], 'other', false],
    [['cid', 'other'], 'cid', true],
    ['cid', 'other', false],
    ['cid', 'cid', true],
    [['cid'], 'other', false],
    ['cid', null, false],
  ] as const) {
    const attempt = begin(flow);
    audience = typeof aud === 'string' ? aud : [...aud];
    claims = { nonce: attempt.location.searchParams.get('nonce'), ...(azp !== undefined ? { azp } : {}) };
    const callback = flow.callback(req({ cookie: attempt.cookie }), `/auth/gitlab/callback?code=a&state=${attempt.state}`);
    if (accepted) assert.equal((await callback).identity?.subject, '34');
    else await rejects(callback, 401, 'id_token_invalid');
  }
});

test('generic OIDC provider requires https endpoints', () => {
  assert.throws(() => oidc({ issuer: 'https://i', clientId: 'c', clientSecret: 's', authorizationEndpoint: 'http://i/a', tokenEndpoint: 'https://i/t', jwksUri: 'https://i/k' }));
});

test('configuration mistakes fail at startup', () => {
  assert.throws(() => gitlab({ url: 'http://gitlab.example', clientId: 'c', clientSecret: 's', scopes: [] }));
  assert.throws(() => gitlab({ url: 'https://gitlab.example/sub', clientId: 'c', clientSecret: 's', scopes: [] }));
  assert.throws(() => gitlab({ clientId: '', clientSecret: 's', scopes: [] }));
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: [] });
  assert.throws(() => loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret: 'short' }));
  assert.throws(() => loginFlow({ provider, publicUrl, callbackPath: 'cb', cookieName: 'f', secret }));
});

test('cookieMaxAgeSeconds keeps the cookie past the attempt so expiry is reported as such', async () => {
  let clock = 0;
  const fake = fakeFetch({});
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: fake.fetcher });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret, ttlSeconds: 600, cookieMaxAgeSeconds: 1800, now: () => clock });
  const { started, state, cookie } = begin(flow);
  assert.match(started.setCookie, /Max-Age=1800$/);
  clock = 700_000;
  await rejects(flow.callback(req({ cookie }), `/cb?code=a&state=${state}`), 400, 'login_expired');
  await rejects(flow.callback(req({ cookie }), `/cb?code=a&state=wrong`), 400, 'invalid_login_state');
  assert.throws(() => loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret, ttlSeconds: 600, cookieMaxAgeSeconds: 60 }));
});

test('providers without an explicit fetch use the global fetch at call time', async () => {
  const original = globalThis.fetch;
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'] });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  const { state, cookie } = begin(flow);
  globalThis.fetch = (async () => jsonResponse({ access_token: 'late' })) as typeof fetch;
  try {
    const result = await flow.callback(req({ cookie }), `/cb?code=a&state=${state}`, { identify: false });
    assert.equal(result.tokens.accessToken, 'late');
  } finally {
    globalThis.fetch = original;
  }
});

test('REST identities require a numeric id, not a numeric string', async () => {
  for (const id of ['1729', -1, 1.5, null]) {
    const fake = fakeFetch({
      'https://github.com/login/oauth/access_token': () => jsonResponse({ access_token: 'gho' }),
      'https://api.github.com/user': () => jsonResponse({ id, login: 'octocat' }),
    });
    const flow = loginFlow({ provider: github({ clientId: 'c', clientSecret: 's', scopes: ['read:user'], fetch: fake.fetcher }), publicUrl, callbackPath: '/cb', cookieName: 'gh', secret });
    const b = begin(flow);
    await rejects(flow.callback(req({ cookie: b.cookie }), `/cb?code=a&state=${b.state}`), 502, 'provider_response_invalid');
  }
});

test('GitLab and GitHub identify bare access tokens through the hardened REST path', async () => {
  for (const [build, endpoint, scopes, issuer] of [
    [gitlab, `${GL}/api/v4/user`, ['read_user'], GL],
    [github, 'https://api.github.com/user', ['read:user'], 'https://github.com'],
  ] as const) {
    let response = () => jsonResponse({ id: 34 });
    const fake = fakeFetch({
      [endpoint]: (call) => {
        assert.equal(new Headers(call.init?.headers).get('authorization'), 'Bearer bare');
        assert.equal(call.init?.redirect, 'error');
        assert.ok(call.init?.signal instanceof AbortSignal);
        return response();
      },
    });
    const provider = build({ clientId: 'c', clientSecret: 's', scopes, fetch: fake.fetcher });
    assert.deepEqual(await provider.identify({ accessToken: 'bare' }, {}), { issuer, subject: '34' });
    assert.equal(fake.calls.length, 1, 'no exchange or JWKS fetch');
    response = () => jsonResponse({ id: '34' });
    await rejects(provider.identify({ accessToken: 'bare' }, {}), 502, 'provider_response_invalid');
    response = () => jsonResponse({ id: 34, pad: 'x'.repeat(64 * 1024) });
    await rejects(provider.identify({ accessToken: 'bare' }, {}), 503, 'provider_unavailable');
    response = () => jsonResponse({}, 401);
    await rejects(provider.identify({ accessToken: 'bare' }, {}), 401, 'invalid_token');
    response = () => new Response(null, { status: 302, headers: { location: 'https://other.example' } });
    await rejects(provider.identify({ accessToken: 'bare' }, {}), 503, 'provider_unavailable');

    const slow = fakeFetch({
      [endpoint]: async (call) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        call.init!.signal!.throwIfAborted();
        return jsonResponse({ id: 34 });
      },
    });
    const timed = build({ clientId: 'c', clientSecret: 's', scopes, fetch: slow.fetcher, timeoutMs: 1 });
    await rejects(timed.identify({ accessToken: 'bare' }, {}), 503, 'provider_unavailable');
  }
});

test('provider bodies over 64 KiB are a provider fault, not parsed', async () => {
  const huge = JSON.stringify({ access_token: 'x', pad: 'y'.repeat(70 * 1024) });
  const { flow } = gitlabFlow({ [`${GL}/oauth/token`]: () => new Response(huge, { headers: { 'content-type': 'application/json' } }) });
  const { state, cookie } = begin(flow);
  await rejects(flow.callback(req({ cookie }), `/auth/callback?code=a&state=${state}`, { identify: false }), 502, 'provider_response_invalid');
  const users = fakeFetch({
    [`${GL}/oauth/token`]: tokenOk,
    [`${GL}/api/v4/user`]: () => new Response(JSON.stringify({ id: 1, pad: 'z'.repeat(70 * 1024) })),
  });
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: users.fetcher });
  const f = loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  const b = begin(f);
  await rejects(f.callback(req({ cookie: b.cookie }), `/cb?code=a&state=${b.state}`), 503, 'provider_unavailable');
});

test('verifyIdToken replaces only the signature check: issuer, nonce and subject still hold', async () => {
  let claims: Record<string, unknown> = {};
  const fake = fakeFetch({ [`${GL}/oauth/token`]: () => jsonResponse({ access_token: 'glat', id_token: 'opaque' }) });
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['openid'], fetch: fake.fetcher, verifyIdToken: async () => claims as never });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  const ok = begin(flow);
  claims = { iss: GL, sub: '184', nonce: ok.location.searchParams.get('nonce') };
  assert.equal((await flow.callback(req({ cookie: ok.cookie }), `/cb?code=a&state=${ok.state}`)).identity?.subject, '184');
  for (const bad of [{ iss: 'https://other', sub: '184' }, { iss: GL, sub: '184', nonce: 'wrong' }, { iss: GL, nonce: 'n' }]) {
    const b = begin(flow);
    claims = { nonce: b.location.searchParams.get('nonce'), ...bad };
    await rejects(flow.callback(req({ cookie: b.cookie }), `/cb?code=a&state=${b.state}`), 401, 'id_token_invalid');
  }
});

test('isProviderFault separates provider trouble from a refusal', async () => {
  const { isProviderFault, AuthError: E } = await import('../src/index.ts');
  assert.equal(isProviderFault(new E(503, 'provider_unavailable')), true);
  assert.equal(isProviderFault(new E(502, 'provider_response_invalid')), true);
  assert.equal(isProviderFault(new E(401, 'authentication_required')), false);
  assert.equal(isProviderFault(new Error('x')), false);
});

test('response-like objects with only json() (test doubles) still work', async () => {
  const fetcher = (async () => ({ ok: true, status: 200, json: async () => ({ access_token: 'from-json-only' }) })) as unknown as typeof fetch;
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: fetcher });
  const flow = loginFlow({ provider, publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  const b = begin(flow);
  const result = await flow.callback(req({ cookie: b.cookie }), `/cb?code=a&state=${b.state}`, { identify: false });
  assert.equal(result.tokens.accessToken, 'from-json-only');
});

test('provider bodies stop being read once they cross the 64 KiB limit (web-dev/auth#10)', async () => {
  const LIMIT = 64 * 1024;
  const CHUNK = 4 * 1024;
  function streamed(total: number, headers: Record<string, string> = {}) {
    const state = { read: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.read >= total) return controller.close();
        state.read += CHUNK;
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
      },
      cancel() {
        state.cancelled = true;
      },
    }, { highWaterMark: 0 });
    return { state, response: new Response(body, { status: 200, headers: { 'content-type': 'application/json', ...headers } }) };
  }
  // A valid JSON object padded with whitespace to exactly `size` bytes.
  function padded(size: number) {
    const json = '{"id":34}';
    return jsonText(json + ' '.repeat(size - json.length));
  }
  function jsonText(text: string) {
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json' } });
  }

  let next: () => Response = () => padded(100);
  const fake = fakeFetch({ [`${GL}/api/v4/user`]: () => next() });
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: fake.fetcher });
  const identify = () => provider.identify({ accessToken: 'bare' }, {});

  assert.deepEqual(await identify(), { issuer: GL, subject: '34' }, 'a normal body');
  next = () => padded(LIMIT);
  assert.deepEqual(await identify(), { issuer: GL, subject: '34' }, 'exactly at the limit');
  next = () => padded(LIMIT + 1);
  await rejects(identify(), 503, 'provider_unavailable');

  const big = streamed(256 * 1024);
  next = () => big.response;
  await rejects(identify(), 503, 'provider_unavailable');
  assert.ok(big.state.cancelled, 'the stream is cancelled');
  assert.ok(big.state.read <= LIMIT + 2 * CHUNK, `read ${big.state.read} bytes, at most one chunk past the limit plus one prefetched`);

  const declared = streamed(256 * 1024, { 'content-length': String(256 * 1024) });
  next = () => declared.response;
  await rejects(identify(), 503, 'provider_unavailable');
  assert.equal(declared.state.read, 0, 'an oversized Content-Length is refused before reading');
});

test('response-like objects with text() but no body stream are held to the 64 KiB limit (web-dev/auth#12)', async () => {
  // A product's fetch wrapper (NextAO's identifyUser) passes on ok, status and text() only.
  let text = '{"id":34}';
  const fetcher = (async () => ({ ok: true, status: 200, text: async () => text })) as unknown as typeof fetch;
  const provider = gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: fetcher });
  const identify = () => provider.identify({ accessToken: 'bare' }, {});
  assert.deepEqual(await identify(), { issuer: GL, subject: '34' });
  text = '{"id":34}'.padEnd(64 * 1024, ' ');
  assert.deepEqual(await identify(), { issuer: GL, subject: '34' }, 'exactly at the limit');
  text = JSON.stringify({ id: 34, padding: 'x'.repeat(64 * 1024) });
  await rejects(identify(), 503, 'provider_unavailable');
});
