import { oauthProvider, type Fetch, type Provider } from './oauth.ts';

export interface OidcOptions {
  id?: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes?: readonly string[];
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  algorithms?: readonly string[];
  fetch?: Fetch;
  timeoutMs?: number;
}

/** Any OpenID Connect provider, configured with explicit endpoints (no discovery at runtime). */
export function oidc(options: OidcOptions): Provider {
  return oauthProvider({
    id: options.id ?? 'oidc',
    issuer: options.issuer,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    scopes: options.scopes ?? ['openid', 'profile', 'email'],
    authorizationEndpoint: options.authorizationEndpoint,
    tokenEndpoint: options.tokenEndpoint,
    idToken: { jwksUri: options.jwksUri, ...(options.algorithms ? { algorithms: options.algorithms } : {}) },
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
}
