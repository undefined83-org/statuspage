import { counted, countOutcome, type AuthCounters } from './counters.ts';
import { clearCookie, readCookie, serializeCookie } from './cookies.ts';
import { randomToken, safeEqual, sealer, sha256 } from './crypto.ts';
import { AuthError, ensure } from './errors.ts';
import { createPkce } from './pkce.ts';
import type { Identity, Provider, TokenSet } from './providers/oauth.ts';
import type { RequestLike } from './request.ts';
import { safeReturnTo } from './return-to.ts';

export type FlowData = string | number | boolean | null | { [key: string]: FlowData } | FlowData[];

export interface LoginFlowOptions {
  provider: Provider;
  /** The product's public origin. `redirect_uri` is always `publicUrl` + `callbackPath`, never derived from Host. */
  publicUrl: string;
  callbackPath: string;
  /** Short-lived cookie that carries the sealed flow state between start and callback. */
  cookieName: string;
  /** Key for sealing the flow cookie, at least 32 characters. */
  secret: string;
  /** How long a sign-in attempt stays valid. Default 600. */
  ttlSeconds?: number;
  /**
   * How long the browser keeps the flow cookie. Default `ttlSeconds`. Set it
   * longer to tell an expired attempt (`login_expired`) from a missing or
   * foreign one (`invalid_login_state`).
   */
  cookieMaxAgeSeconds?: number;
  /** Paths never used as a return destination (the auth routes are always excluded). */
  excludeReturnTo?: readonly string[];
  now?: () => number;
  counters?: AuthCounters;
}

export interface StartResult {
  location: string;
  setCookie: string;
}

export interface CallbackResult {
  tokens: TokenSet;
  /** Present when `identify` was requested, and always for providers that return an ID token. */
  identity?: Identity;
  /** A validated same-origin path, or null. */
  returnTo: string | null;
  /** The value passed to `start({ data })`. */
  data?: FlowData;
}

interface SavedFlow {
  s: string;
  v: string;
  n?: string;
  r?: string;
  d?: FlowData;
  e: number;
}

const MAX_CODE = 8192;

function single(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

/**
 * Authorization-code sign-in with PKCE S256 and state (plus a nonce for ID
 * tokens), bound to the browser through a sealed cookie. Callers must send
 * `clearCookie` on every callback exit.
 *
 * Callback errors (`AuthError`, status 400 unless noted):
 * - `invalid_login_state`: no, foreign or tampered flow cookie, state mismatch, replay, missing or duplicated parameters
 * - `login_expired`: a genuine attempt older than `ttlSeconds`
 * - `provider_denied`: the user declined (`error=access_denied`); `provider_error`: any other provider `error`
 * - from the provider: `login_failed` (401), `provider_unavailable` (503), `id_token_invalid` (401)
 */
export function loginFlow(options: LoginFlowOptions) {
  if (options.secret.length < 32) throw new TypeError('loginFlow secret must be at least 32 characters');
  const publicOrigin = new URL(options.publicUrl).origin;
  if (!options.callbackPath.startsWith('/')) throw new TypeError('callbackPath must start with /');
  const redirectUri = publicOrigin + options.callbackPath;
  const ttlSeconds = options.ttlSeconds ?? 600;
  const cookieMaxAge = options.cookieMaxAgeSeconds ?? ttlSeconds;
  if (cookieMaxAge < ttlSeconds) throw new TypeError('cookieMaxAgeSeconds must be at least ttlSeconds');
  const now = options.now ?? (() => Date.now());
  const box = sealer(options.secret, 'flow');
  // 0.5.x accepts in-flight sign-ins from before purpose binding; remove in 0.6.
  const legacy = sealer(options.secret);
  const exclude = [...(options.excludeReturnTo ?? []), options.callbackPath];

  return {
    redirectUri,
    clearCookie: clearCookie(options.cookieName),

    start(input: { returnTo?: string | null; data?: FlowData } = {}): StartResult {
      const state = randomToken(32);
      const pkce = createPkce();
      const nonce = options.provider.usesNonce ? randomToken(32) : undefined;
      const returnTo = safeReturnTo(input.returnTo, { publicUrl: publicOrigin, exclude });
      const saved: SavedFlow = {
        s: state,
        v: pkce.verifier,
        e: now() + ttlSeconds * 1000,
        ...(nonce !== undefined ? { n: nonce } : {}),
        ...(returnTo !== null ? { r: returnTo } : {}),
        ...(input.data !== undefined ? { d: input.data } : {}),
      };
      const result = {
        location: options.provider.authorizationUrl({ redirectUri, state, codeChallenge: pkce.challenge, ...(nonce !== undefined ? { nonce } : {}) }),
        setCookie: serializeCookie(options.cookieName, box.seal(saved), cookieMaxAge),
      };
      if (options.counters) countOutcome(options.counters, 'login.start');
      return result;
    },

    /**
     * `url` is the callback request's URL (absolute, or a path with query).
     * `consume` atomically records sha256(state) (base64url) until `expiresAt`
     * (epoch ms), returning false for a replay. Called before code exchange.
     */
    callback: counted(options.counters, 'login.callback.success', 'login.callback', async (request: RequestLike, url: URL | string, input: { identify?: boolean; consume?: (stateHash: string, expiresAt: number) => Promise<boolean> } = {}): Promise<CallbackResult> => {
      const params = (typeof url === 'string' ? new URL(url, publicOrigin) : url).searchParams;
      const raw = readCookie(request, options.cookieName);
      const bound = raw === null ? null : box.open(raw);
      const saved = (bound ?? (raw === null ? null : legacy.open(raw))) as SavedFlow | null;
      ensure(saved && typeof saved.s === 'string' && typeof saved.v === 'string' && typeof saved.e === 'number', 400, 'invalid_login_state');
      if (params.has('error')) throw new AuthError(400, params.get('error') === 'access_denied' ? 'provider_denied' : 'provider_error');
      const state = single(params, 'state');
      const code = single(params, 'code');
      ensure(state !== null && state.length <= 256 && safeEqual(state, saved.s), 400, 'invalid_login_state');
      ensure(code !== null && code.length > 0 && code.length <= MAX_CODE, 400, 'invalid_login_state');
      const at = now();
      ensure(saved.e > at, 400, 'login_expired');
      // Legacy cookies have no issue time; accept only their final ten minutes.
      ensure(bound !== null || saved.e <= at + 600_000, 400, 'invalid_login_state');
      if (input.consume) ensure(await input.consume(sha256(state), saved.e), 400, 'invalid_login_state');

      const tokens = await options.provider.exchangeCode({ code, codeVerifier: saved.v, redirectUri });
      const result: CallbackResult = {
        tokens,
        returnTo: safeReturnTo(saved.r, { publicUrl: publicOrigin, exclude }),
        ...(saved.d !== undefined ? { data: saved.d } : {}),
      };
      if (options.provider.usesNonce || (input.identify ?? true)) {
        result.identity = await options.provider.identify(tokens, saved.n !== undefined ? { nonce: saved.n } : {});
      }
      return result;
    }),
  };
}
