import type { JWTPayload } from 'jose';
import { ensure } from '../errors.ts';
import { fetchUser, numericId, oauthProvider, type Fetch, type Identity, type Provider } from './oauth.ts';

export const UNDEFINED83_GITLAB = 'https://gitlab.undefined83.org';

export interface GitLabOptions {
  /** GitLab origin. Defaults to the undefined83 instance. */
  url?: string;
  clientId: string;
  clientSecret: string;
  /** For example `['read_user']`, or `['openid', 'read_api']`. Including `openid` turns on ID-token verification and a nonce. */
  scopes: readonly string[];
  fetch?: Fetch;
  timeoutMs?: number;
  /** Replaces the ID token's signature/issuer/audience/age check. For tests only; azp, nonce and subject are still checked. */
  verifyIdToken?: (idToken: string) => Promise<JWTPayload>;
}

/**
 * Sign in with GitLab. With `openid` in `scopes` the identity comes from the
 * verified ID token; otherwise from `GET /api/v4/user`. Either way the subject
 * is GitLab's numeric user id.
 */
export function gitlab(options: GitLabOptions): Provider {
  const origin = new URL(options.url ?? UNDEFINED83_GITLAB);
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username) {
    throw new TypeError('gitlab url must be a bare https origin');
  }
  const issuer = origin.origin;
  const oidc = options.scopes.includes('openid');
  return oauthProvider({
    id: 'gitlab',
    issuer,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    scopes: options.scopes,
    authorizationEndpoint: `${issuer}/oauth/authorize`,
    tokenEndpoint: `${issuer}/oauth/token`,
    ...(oidc ? { idToken: { jwksUri: `${issuer}/oauth/discovery/keys`, ...(options.verifyIdToken ? { verify: options.verifyIdToken } : {}) } } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    async identify(tokens, fetcher): Promise<Identity> {
      const user = await fetchUser(fetcher, `${issuer}/api/v4/user`, tokens.accessToken, {}, options.timeoutMs);
      const subject = numericId(user['id']);
      ensure(subject, 502, 'provider_response_invalid');
      const identity: Identity = { issuer, subject };
      if (typeof user['username'] === 'string') identity.username = user['username'];
      if (typeof user['email'] === 'string') identity.email = user['email'];
      if (typeof user['name'] === 'string') identity.name = user['name'];
      return identity;
    },
  });
}
