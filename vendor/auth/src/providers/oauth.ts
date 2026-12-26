import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { AuthError, ensure } from '../errors.ts';

export type Fetch = typeof fetch;

export interface TokenSet {
  /** Sufficient on its own for GitLab (without openid scopes) and GitHub REST identification. */
  accessToken: string;
  refreshToken?: string;
  /** Seconds until the access token expires, as the provider reported it. */
  expiresIn?: number;
  idToken?: string;
  scope?: string;
}

/** Who signed in. `subject` is the provider's stable numeric or opaque id, never a username or email. */
export interface Identity {
  issuer: string;
  subject: string;
  username?: string;
  email?: string;
  name?: string;
}

export interface AuthorizationRequest {
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce?: string;
}

export interface Provider {
  /** Short name used in routes and logs: `gitlab`, `github`, … */
  readonly id: string;
  readonly issuer: string;
  /** True when sign-in returns an ID token, so the flow must send and check a nonce. */
  readonly usesNonce: boolean;
  authorizationUrl(request: AuthorizationRequest): string;
  exchangeCode(input: { code: string; codeVerifier: string; redirectUri: string }): Promise<TokenSet>;
  refresh(input: { refreshToken: string; redirectUri: string }): Promise<TokenSet>;
  /** GitLab without openid and GitHub accept `{ accessToken }` with `{}`; OIDC requires an ID token and nonce. */
  identify(tokens: TokenSet, check: { nonce?: string }): Promise<Identity>;
}

export interface OAuthProviderOptions {
  id: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: readonly string[];
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /**
   * Present when the provider returns an ID token to verify. `verify` replaces
   * only the signature, issuer, audience and age check (for tests); the
   * authorized party, nonce and subject checks always run.
   */
  idToken?: { jwksUri: string; algorithms?: readonly string[]; verify?: (idToken: string) => Promise<JWTPayload> };
  identify?: (tokens: TokenSet, fetcher: Fetch) => Promise<Identity>;
  extraAuthorizationParams?: Readonly<Record<string, string>>;
  fetch?: Fetch;
  timeoutMs?: number;
}

const MAX_TOKEN_LENGTH = 8192;

/** The global fetch, looked up per call so tests and runtimes that replace it later are honoured. */
const globalFetch: Fetch = (input, init) => fetch(input, init);

/**
 * Remote key sets shared by every provider in the process, per fetch and JWKS
 * URL. Products build providers per request; without this each sign-in
 * refetched the provider's keys (one extra round trip). jose refetches on an
 * unknown `kid` (key rotation) with a cooldown, so sharing is safe.
 */
const keySets = new WeakMap<Fetch, Map<string, JWTVerifyGetKey>>();

function sharedKeySet(fetcher: Fetch, jwksUri: URL, timeoutMs: number): JWTVerifyGetKey {
  let byUri = keySets.get(fetcher);
  if (!byUri) keySets.set(fetcher, (byUri = new Map()));
  let keys = byUri.get(jwksUri.href);
  if (!keys) {
    keys = createRemoteJWKSet(jwksUri, { timeoutDuration: timeoutMs, [customFetch]: fetcher });
    byUri.set(jwksUri.href, keys);
  }
  return keys;
}
/** Statuses that mean "try again later", not "no". */
const TRANSIENT_STATUSES = new Set([408, 425, 429]);
/** Largest provider response body read. A bigger one is treated as a provider fault. */
export const MAX_PROVIDER_BODY_BYTES = 64 * 1024;

/**
 * Parses the provider body as JSON, refusing one over MAX_PROVIDER_BODY_BYTES.
 *
 * Only a real streamed Response bounds memory and bandwidth: the stream is
 * cancelled as soon as the limit is crossed, so an oversized body is never read
 * or held whole (web-dev/auth#10). A response-like object with text() and no
 * stream has already been consumed by whoever produced it; the SDK can only
 * refuse the accepted text afterwards, not bound what was read (web-dev/auth#12).
 * Products should hand the SDK the fetch Response itself, not a wrapper.
 */
async function boundedJson(response: Response): Promise<unknown> {
  // A response-like object without text() (products' test doubles) is read as
  // JSON directly; real fetch Responses are always size-checked.
  if (typeof response.text !== 'function') return response.json() as Promise<unknown>;
  // Content-Length is advisory: refuse early when it is too big, but count bytes regardless.
  const declared = Number(response.headers?.get('content-length'));
  if (declared > MAX_PROVIDER_BODY_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new TypeError('provider response exceeded limit');
  }
  // Compatibility for a product's fetch wrapper: text() has already read the
  // whole body, so this refuses the accepted text but does not bound the read.
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_PROVIDER_BODY_BYTES) throw new TypeError('provider response exceeded limit');
    return JSON.parse(text) as unknown;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PROVIDER_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new TypeError('provider response exceeded limit');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

function https(url: string, what: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new TypeError(`${what} must be https: ${url}`);
  return parsed;
}

function tokenString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TOKEN_LENGTH;
}

/** A confidential OAuth 2.0 client that always uses PKCE (S256), optionally verifying OIDC ID tokens. */
export function oauthProvider(options: OAuthProviderOptions): Provider {
  const authorize = https(options.authorizationEndpoint, 'authorizationEndpoint');
  const tokenUrl = https(options.tokenEndpoint, 'tokenEndpoint');
  if (!options.clientId || !options.clientSecret) throw new TypeError(`${options.id}: clientId and clientSecret are required`);
  const fetcher: Fetch = options.fetch ?? globalFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function tokenRequest(params: Record<string, string>, failure: string): Promise<TokenSet> {
    let response: Response;
    try {
      response = await fetcher(tokenUrl.href, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ client_id: options.clientId, client_secret: options.clientSecret, ...params }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new AuthError(503, 'provider_unavailable');
    }
    if (response.status >= 500 || TRANSIENT_STATUSES.has(response.status)) throw new AuthError(503, 'provider_unavailable');
    let data: Record<string, unknown>;
    try {
      const parsed = await boundedJson(response);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError('not an object');
      data = parsed as Record<string, unknown>;
    } catch {
      throw new AuthError(response.ok ? 502 : 401, response.ok ? 'provider_response_invalid' : failure);
    }
    // GitHub reports errors with HTTP 200 and an `error` field.
    ensure(response.ok && data['error'] === undefined, 401, failure);
    ensure(tokenString(data['access_token']), 401, failure);
    const tokens: TokenSet = { accessToken: data['access_token'] };
    if (tokenString(data['refresh_token'])) tokens.refreshToken = data['refresh_token'];
    if (tokenString(data['id_token'])) tokens.idToken = data['id_token'];
    if (typeof data['scope'] === 'string') tokens.scope = data['scope'];
    const expiresIn = Number(data['expires_in']);
    if (Number.isFinite(expiresIn) && expiresIn > 0) tokens.expiresIn = expiresIn;
    return tokens;
  }

  async function verifyIdToken(idToken: string | undefined, nonce: string | undefined): Promise<Identity> {
    ensure(options.idToken && idToken, 401, 'id_token_missing');
    let payload: JWTPayload;
    try {
      if (options.idToken.verify) {
        payload = await options.idToken.verify(idToken);
        if (payload.iss !== options.issuer) throw new TypeError('issuer');
      } else {
        const keys = sharedKeySet(fetcher, https(options.idToken.jwksUri, 'jwksUri'), timeoutMs);
        ({ payload } = await jwtVerify(idToken, keys, {
          issuer: options.issuer,
          audience: options.clientId,
          algorithms: [...(options.idToken.algorithms ?? ['RS256'])],
          requiredClaims: ['sub', 'exp', 'iat'],
          maxTokenAge: '5m',
          clockTolerance: 5,
        }));
      }
    } catch {
      throw new AuthError(401, 'id_token_invalid');
    }
    ensure(!(Array.isArray(payload.aud) && payload.aud.length > 1) || payload['azp'] === options.clientId, 401, 'id_token_invalid');
    ensure(payload['azp'] === undefined || payload['azp'] === options.clientId, 401, 'id_token_invalid');
    ensure(nonce !== undefined && payload['nonce'] === nonce, 401, 'id_token_invalid');
    ensure(typeof payload.sub === 'string' && payload.sub.length > 0 && payload.sub.length <= 255, 401, 'id_token_invalid');
    const identity: Identity = { issuer: options.issuer, subject: payload.sub };
    if (typeof payload['nickname'] === 'string') identity.username = payload['nickname'];
    else if (typeof payload['preferred_username'] === 'string') identity.username = payload['preferred_username'];
    if (typeof payload['email'] === 'string') identity.email = payload['email'];
    if (typeof payload['name'] === 'string') identity.name = payload['name'];
    return identity;
  }

  return {
    id: options.id,
    issuer: options.issuer,
    usesNonce: options.idToken !== undefined,
    authorizationUrl({ redirectUri, state, codeChallenge, nonce }) {
      const url = new URL(authorize);
      url.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: options.scopes.join(' '),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        ...(nonce !== undefined ? { nonce } : {}),
        ...options.extraAuthorizationParams,
      }).toString();
      return url.href;
    },
    exchangeCode({ code, codeVerifier, redirectUri }) {
      return tokenRequest({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }, 'login_failed');
    },
    refresh({ refreshToken, redirectUri }) {
      return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, redirect_uri: redirectUri }, 'authentication_required');
    },
    async identify(tokens, { nonce }) {
      if (options.idToken) return verifyIdToken(tokens.idToken, nonce);
      ensure(options.identify, 500, 'provider_cannot_identify');
      return options.identify(tokens, fetcher);
    },
  };
}

/** GET a JSON user endpoint with the access token. 401/403 means the token is bad; anything else unexpected is the provider's fault. */
export async function fetchUser(fetcher: Fetch, url: string, accessToken: string, headers: Record<string, string> = {}, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new AuthError(503, 'provider_unavailable');
  }
  if (response.status === 401 || response.status === 403) throw new AuthError(401, 'invalid_token');
  ensure(response.ok, 503, 'provider_unavailable');
  let parsed: unknown;
  try {
    parsed = await boundedJson(response);
  } catch {
    throw new AuthError(503, 'provider_unavailable');
  }
  ensure(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed), 503, 'provider_unavailable');
  return parsed as Record<string, unknown>;
}

/** A positive integer user id from a provider's REST API (GitLab and GitHub return numbers), as a string. */
export function numericId(value: unknown): string | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
}
