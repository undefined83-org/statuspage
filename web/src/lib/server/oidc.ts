import {
  sha256,
  AuthError,
  clearCookie,
  loginFlow,
  oidc as oidcProvider,
  safeReturnTo,
} from "@undefined83/auth";
import { upsert_from_login } from "@status-page/core/admin_identity";
import type { Queryable } from "./db";
import {
  sessionKey,
  sign_value,
  verify,
  set_cookie,
  clear_cookie,
  from_cookie_header,
} from "./session";
import { counters, countAuth } from "./auth-counters";
import { text } from "./http";
import { require_same_origin } from "./csrf";
export const FLOW_COOKIE = "__Host-sp_oauth",
  FLOW_TTL_SECS = 600;
export function config() {
  const get = (key: string) => process.env[`STATUS_PAGE_OIDC_${key}`]?.trim();
  const issuer = get("ISSUER")?.replace(/\/+$/, "");
  const client_id = get("CLIENT_ID"),
    client_secret = get("CLIENT_SECRET"),
    redirect_uri = get("REDIRECT_URI");
  if (!issuer || !client_id || !client_secret || !redirect_uri) return null;
  return {
    issuer,
    client_id,
    client_secret,
    redirect_uri,
    authorize_endpoint:
      get("AUTHORIZE_ENDPOINT") ?? `${issuer}/oauth/authorize`,
    token_endpoint: get("TOKEN_ENDPOINT") ?? `${issuer}/oauth/token`,
    jwks_uri: get("JWKS_URI") ?? `${issuer}/oauth/discovery/keys`,
  };
}
export function sanitize_return_to(path: string | null): string {
  return (
    safeReturnTo(path, {
      publicUrl: "https://status.example",
      exclude: ["/auth/login", "/auth/callback", "/auth/logout"],
    }) ?? "/admin"
  );
}
// Kept for the RFC7636 conformance vector; the flow generates PKCE itself.
export const pkce_challenge = (v: string) => sha256(v);

function configuredFlow(
  cfg: NonNullable<ReturnType<typeof config>>,
  key: Buffer,
) {
  const redirect = new URL(cfg.redirect_uri);
  const provider = oidcProvider({
    issuer: cfg.issuer,
    clientId: cfg.client_id,
    clientSecret: cfg.client_secret,
    scopes: ["openid", "profile", "email"],
    authorizationEndpoint: cfg.authorize_endpoint,
    tokenEndpoint: cfg.token_endpoint,
    jwksUri: cfg.jwks_uri,
  });
  const flow = loginFlow({
    counters,
    provider: {
      ...provider,
      authorizationUrl(input) {
        const target = new URL(provider.authorizationUrl(input));
        target.searchParams.set("response_mode", "query");
        return target.toString();
      },
    },
    publicUrl: redirect.origin,
    callbackPath: redirect.pathname + redirect.search + redirect.hash,
    cookieName: FLOW_COOKIE,
    secret: key.toString("hex"),
    ttlSeconds: FLOW_TTL_SECS,
    excludeReturnTo: ["/auth/login", "/auth/callback", "/auth/logout"],
  });
  // URL parsing normalizes some spellings. Never silently register a different URI.
  if (flow.redirectUri !== cfg.redirect_uri)
    throw new TypeError(
      "STATUS_PAGE_OIDC_REDIRECT_URI must round-trip exactly",
    );
  return flow;
}

function callbackStatus(error: unknown): number {
  if (!(error instanceof AuthError)) return 500;
  switch (error.code) {
    case "login_failed":
    case "provider_unavailable":
    case "provider_response_invalid":
    case "id_token_missing":
      return 502;
    case "invalid_login_state":
    case "login_expired":
    case "provider_denied":
    case "provider_error":
    case "id_token_invalid":
      return 400;
    default:
      return 500;
  }
}
export async function oidc(
  pool: Queryable,
  request: Request,
): Promise<Response | null> {
  const url = new URL(request.url),
    cfg = config(),
    key = sessionKey();
  const callback = url.pathname === "/auth/callback";
  if (!["/auth/login", "/auth/callback", "/auth/logout"].includes(url.pathname))
    return null;
  // Disabled or broken configuration cannot construct a flow. Its SDK cookie
  // clearing value is still available, and the existing 404/500 stays intact.
  if (!cfg || !key)
    return callback
      ? text("", 404, { "set-cookie": clearCookie(FLOW_COOKIE) })
      : null;
  if (url.pathname === "/auth/logout") {
    if (request.method !== "POST") return text("", 405, { allow: "POST" });
    const raw = from_cookie_header(request.headers.get("cookie")),
      claims = raw ? verify(raw, key) : null;
    let status = 204;
    if (claims) {
      require_same_origin(request);
      try {
        await pool.query(
          "UPDATE admin_users SET session_epoch=session_epoch+1,updated_at=now() WHERE user_id=$1 AND session_epoch=$2",
          [claims.sub, claims.epoch],
        );
      } catch {
        status = 503;
      }
    }
    const headers = new Headers();
    headers.append("set-cookie", clear_cookie());
    headers.append("set-cookie", clear_cookie(FLOW_COOKIE));
    if (status === 204) countAuth("session.revoke.success");
    return text("", status, headers);
  }
  let flow;
  try {
    flow = configuredFlow(cfg, key);
  } catch (error) {
    if (callback)
      return text("", 500, { "set-cookie": clearCookie(FLOW_COOKIE) });
    throw error;
  }
  if (!["GET", "HEAD"].includes(request.method))
    return text("", 405, {
      allow: "GET,HEAD",
      ...(callback ? { "set-cookie": flow.clearCookie } : {}),
    });
  const now = Math.floor(Date.now() / 1000);
  if (url.pathname === "/auth/login") {
    const started = flow.start({
      returnTo: sanitize_return_to(url.searchParams.get("return_to")),
    });
    return text("", 302, {
      location: started.location,
      "set-cookie": started.setCookie,
    });
  }
  const failure = (status: number) =>
    text("login failed", status, { "set-cookie": flow.clearCookie });
  let result;
  try {
    result = await flow.callback(request, url);
  } catch (error) {
    return failure(callbackStatus(error));
  }
  const identity = result.identity;
  if (!identity) return failure(400);
  try {
    // The SDK has verified this ID token. Its username prefers nickname; the
    // product has always used name, then preferred_username, never nickname.
    const profile = JSON.parse(
      Buffer.from(result.tokens.idToken!.split(".")[1], "base64url").toString(),
    ) as {
      email?: string | null;
      name?: string | null;
      preferred_username?: string | null;
    };
    const user = await upsert_from_login(
      pool,
      identity.subject,
      profile.email ?? null,
      profile.name ?? profile.preferred_username ?? null,
    );
    const headers = new Headers({
      location: sanitize_return_to(result.returnTo),
    });
    headers.append(
      "set-cookie",
      set_cookie(
        sign_value(
          {
            sub: user.user_id,
            epoch: user.session_epoch,
            exp: now + 12 * 3600,
          },
          key,
        ),
      ),
    );
    headers.append("set-cookie", flow.clearCookie);
    countAuth("session.issued");
    return text("", 302, headers);
  } catch {
    return failure(500);
  }
}
