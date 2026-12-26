import { ensure } from '../errors.ts';
import { fetchUser, numericId, oauthProvider, type Fetch, type Identity, type Provider } from './oauth.ts';

export const GITHUB_ISSUER = 'https://github.com';

export interface GitHubOptions {
  clientId: string;
  clientSecret: string;
  /** For example `['read:user']` or `['read:org']`. */
  scopes: readonly string[];
  fetch?: Fetch;
  timeoutMs?: number;
}

/** Sign in with a GitHub OAuth App. The subject is GitHub's numeric user id, never the login. */
export function github(options: GitHubOptions): Provider {
  return oauthProvider({
    id: 'github',
    issuer: GITHUB_ISSUER,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    scopes: options.scopes,
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    async identify(tokens, fetcher): Promise<Identity> {
      const user = await fetchUser(fetcher, 'https://api.github.com/user', tokens.accessToken, {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'undefined83-auth',
      }, options.timeoutMs);
      const subject = numericId(user['id']);
      ensure(subject, 502, 'provider_response_invalid');
      const identity: Identity = { issuer: GITHUB_ISSUER, subject };
      if (typeof user['login'] === 'string') identity.username = user['login'];
      if (typeof user['email'] === 'string') identity.email = user['email'];
      if (typeof user['name'] === 'string') identity.name = user['name'];
      return identity;
    },
  });
}
