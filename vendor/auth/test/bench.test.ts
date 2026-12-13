// Round-trip benchmark: provider calls per sign-in journey, ratcheted against
// bench/ceilings.json (web-dev/auth#5). Counts, not times: deterministic in CI.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { github, gitlab, loginFlow, memorySessionStore, oidc, sealedSession, serverSessions } from '../src/index.ts';
import { jsonResponse, pair, req } from './helpers.ts';

const ceilings: Record<string, number> = JSON.parse(readFileSync(new URL('../bench/ceilings.json', import.meta.url), 'utf8')).ceilings;
const counts: Record<string, number> = {};
const publicUrl = 'https://app.undefined83.org';
const secret = 's'.repeat(40);
const GL = 'https://gitlab.undefined83.org';

function counter(handler: (url: string) => Response | Promise<Response>) {
  const state = { calls: 0 };
  const fetcher = (async (input: string | URL | Request) => {
    state.calls += 1;
    return handler(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  }) as typeof fetch;
  return { fetcher, state };
}

async function signIn(flow: ReturnType<typeof loginFlow>, identify = true) {
  const started = flow.start();
  const state = new URL(started.location).searchParams.get('state')!;
  const nonce = new URL(started.location).searchParams.get('nonce');
  return { result: () => flow.callback(req({ cookie: pair(started.setCookie) }), `/cb?code=c&state=${state}`, { identify }), nonce };
}

test('start sign-in makes no provider call', async () => {
  const c = counter(() => jsonResponse({}));
  loginFlow({ provider: gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: c.fetcher }), publicUrl, callbackPath: '/cb', cookieName: 'f', secret }).start();
  counts.start_sign_in = c.state.calls;
});

test('OAuth callbacks', async () => {
  const gl = counter((url) => url.endsWith('/oauth/token') ? jsonResponse({ access_token: 'a' }) : jsonResponse({ id: 1, username: 'u' }));
  const glFlow = loginFlow({ provider: gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: gl.fetcher }), publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  await (await signIn(glFlow)).result();
  counts.callback_oauth_gitlab_identify = gl.state.calls;
  gl.state.calls = 0;
  await (await signIn(glFlow, false)).result();
  counts.callback_oauth_gitlab_no_identify = gl.state.calls;

  const gh = counter((url) => url.includes('access_token') ? jsonResponse({ access_token: 'a' }) : jsonResponse({ id: 2, login: 'u' }));
  const ghFlow = loginFlow({ provider: github({ clientId: 'c', clientSecret: 's', scopes: ['read:user'], fetch: gh.fetcher }), publicUrl, callbackPath: '/cb', cookieName: 'f', secret });
  await (await signIn(ghFlow)).result();
  counts.callback_oauth_github_identify = gh.state.calls;
});

test('OIDC callbacks fetch the JWKS once per process, even with a provider built per sign-in', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'bench', alg: 'RS256' };
  let nonce = '';
  const c = counter(async (url) => url.endsWith('/keys')
    ? jsonResponse({ keys: [jwk] })
    : jsonResponse({ access_token: 'a', id_token: await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: 'bench' }).setIssuer('https://idp.bench').setAudience('c').setSubject('7').setIssuedAt().setExpirationTime('2m').sign(privateKey) }));
  const build = () => loginFlow({
    provider: oidc({ issuer: 'https://idp.bench', clientId: 'c', clientSecret: 's', authorizationEndpoint: 'https://idp.bench/a', tokenEndpoint: 'https://idp.bench/t', jwksUri: 'https://idp.bench/keys', fetch: c.fetcher }),
    publicUrl, callbackPath: '/cb', cookieName: 'f', secret,
  });
  for (let i = 0; i < 10; i += 1) {
    const attempt = await signIn(build());
    nonce = attempt.nonce!;
    await attempt.result();
    if (i === 0) counts.callback_oidc_first_in_process = c.state.calls;
  }
  counts.callback_oidc_10_sign_ins_new_provider_each = c.state.calls;
});

test('refresh and session reads', async () => {
  const c = counter(() => jsonResponse({ access_token: 'a2', refresh_token: 'r2' }));
  await gitlab({ clientId: 'c', clientSecret: 's', scopes: ['read_user'], fetch: c.fetcher }).refresh({ refreshToken: 'r', redirectUri: `${publicUrl}/cb` });
  counts.refresh = c.state.calls;

  const reads = counter(() => jsonResponse({}));
  const sessions = serverSessions({ cookieName: 's', secret, store: memorySessionStore(), idleSeconds: 60, absoluteSeconds: 600 });
  const { setCookie } = await sessions.create({ user: 'u' });
  await sessions.read(req({ cookie: pair(setCookie) }));
  counts.server_session_read = reads.state.calls;
  const sealed = sealedSession<{ expires: number }>({ cookieName: 'x', secret });
  sealed.read(req({ cookie: pair(sealed.issue({ expires: Date.now() + 1000 }, 60)) }));
  counts.sealed_session_read = reads.state.calls;
});

test('ratchet: every journey matches its ceiling', () => {
  for (const [journey, ceiling] of Object.entries(ceilings)) {
    const count = counts[journey];
    assert.notEqual(count, undefined, `no measurement for ${journey}`);
    assert.ok(count! <= ceiling, `${journey}: ${count} provider round trips, ceiling ${ceiling}. A change added round trips.`);
    assert.ok(count! >= ceiling, `${journey}: ${count} round trips, below its ceiling ${ceiling}. Lower bench/ceilings.json to ${count} to lock the gain in.`);
  }
  console.log('provider round trips per journey:', JSON.stringify(counts));
});
