import { isIP } from 'node:net';
import { normalizeEmail } from '../../core/src/notify.ts';
import { resolve, type Lookup, type Secret } from './secret.ts';
export const RESERVED_TEST_DOMAINS = [
  'test',
  'example',
  'invalid',
  'localhost',
  'example.com',
  'example.net',
  'example.org',
];
export class RecipientGuard {
  readonly domains: string[] | null;
  constructor(domains: string[] | null = null) {
    this.domains = domains;
  }
  permits(address: string): boolean {
    if (this.domains === null) return true;
    const at = address.lastIndexOf('@');
    if (at < 0) return false;
    const domain = address.slice(at + 1).toLowerCase();
    return this.domains.some((d) => domain === d || domain.endsWith(`.${d}`));
  }
  static testDomainsOnly(): RecipientGuard {
    return new RecipientGuard(RESERVED_TEST_DOMAINS);
  }
}
export type TlsMode = 'starttls' | 'tls' | 'none';
export interface SmtpConfig {
  host: string;
  port: number;
  tls: TlsMode;
  username?: string;
  password: Secret | null;
  timeout: number;
}
export interface DeliveryConfig {
  max_attempts: number;
  backoff_base: number;
  backoff_cap: number;
  poll_interval: number;
  batch_size: number;
  lease: number;
}
// Incident webhooks are delivered even when mail is disabled; these match the mail defaults.
export const WEBHOOK_ONLY_DELIVERY: DeliveryConfig = {
  max_attempts: 5,
  backoff_base: 60000,
  backoff_cap: 3600000,
  poll_interval: 5000,
  batch_size: 20,
  lease: 120000,
};
export interface WorkerConfig extends DeliveryConfig {
  public_url: string;
  from: { name?: string; address: string };
  smtp: SmtpConfig;
  token_key: Secret;
  guard: RecipientGuard;
  test_mode: boolean;
}
export function isLoopbackHost(host: string): boolean {
  host = host.replace(/^\[|\]$/g, '');
  return (
    host.toLowerCase() === 'localhost' ||
    (isIP(host) === 4 && host.startsWith('127.')) ||
    host === '::1'
  );
}
export function isMailDisabled(
  lookup: Lookup = (k) => process.env[k],
): boolean {
  const v = lookup('STATUS_PAGE_MAIL_DISABLED')?.trim().toLowerCase() ?? '';
  return v === '1' || v === 'true' || v === 'yes';
}
export function fromLookupOptional(
  lookup: Lookup = (k) => process.env[k],
): WorkerConfig | null {
  return isMailDisabled(lookup) ? null : fromLookup(lookup);
}
export function fromLookup(
  lookup: Lookup = (k) => process.env[k],
): WorkerConfig {
  const get = (k: string): string | undefined => lookup(k)?.trim() || undefined;
  const required = (k: string): string => {
    const v = get(k);
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const invalid = (k: string, reason: string): never => {
    throw new Error(`${k}: ${reason}`);
  };
  const test_mode = ['1', 'true', 'yes'].includes(
    get('STATUS_PAGE_MAIL_TEST_MODE') ?? '',
  );
  const public_url = required('STATUS_PAGE_PUBLIC_URL').replace(/\/+$/, '');
  const parsedUrl = URL.parse(public_url);
  if (
    !/^https?:\/\//.test(public_url) ||
    !parsedUrl ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash ||
    (parsedUrl.protocol === 'http:' && parsedUrl.pathname !== '/')
  )
    return invalid('STATUS_PAGE_PUBLIC_URL', 'must be an http(s) origin');
  // Match the existing origin gate, including loopback-only HTTP links.
  if (
    parsedUrl.protocol === 'http:' &&
    (!isLoopbackHost(parsedUrl.hostname) ||
      !public_url.toLowerCase().startsWith(`http://${parsedUrl.hostname}`))
  )
    return invalid(
      'STATUS_PAGE_PUBLIC_URL',
      'must be https:// (links carry bearer tokens)',
    );
  const mailbox = required('STATUS_PAGE_MAIL_FROM');
  const match = /^(.*?)\s*<([^<>]+)>$/.exec(mailbox);
  const address = match ? match[2] : mailbox;
  try {
    normalizeEmail(address);
    if (/[\r\n]/.test(mailbox)) throw new Error();
  } catch {
    invalid('STATUS_PAGE_MAIL_FROM', 'not a mailbox');
  }
  const from = { name: match?.[1].trim() || undefined, address };
  const host = required('STATUS_PAGE_SMTP_HOST');
  const tls = get('STATUS_PAGE_SMTP_TLS') ?? 'starttls';
  if (!['starttls', 'tls', 'none'].includes(tls))
    invalid('STATUS_PAGE_SMTP_TLS', 'expected starttls, tls or none');
  if (tls === 'none' && !isLoopbackHost(host))
    invalid(
      'STATUS_PAGE_SMTP_TLS',
      'none is allowed only for a loopback relay',
    );
  if (test_mode && !isLoopbackHost(host))
    invalid(
      'STATUS_PAGE_MAIL_TEST_MODE',
      'test mode delivers to a loopback SMTP sink only',
    );
  const number = (k: string, fallback: number): number => {
    const v = get(k);
    if (!v) return fallback;
    if (!/^\+?\d+$/.test(v) || BigInt(v) > 18446744073709551615n)
      invalid(k, 'not a number');
    return Number(v);
  };
  const portRaw = get('STATUS_PAGE_SMTP_PORT');
  if (portRaw && (!/^\+?\d+$/.test(portRaw) || BigInt(portRaw) > 65535n))
    invalid('STATUS_PAGE_SMTP_PORT', 'not a port');
  const port = portRaw
    ? Number(portRaw)
    : tls === 'tls'
      ? 465
      : tls === 'none'
        ? 25
        : 587;
  const username = get('STATUS_PAGE_SMTP_USERNAME');
  const password = resolve('STATUS_PAGE_SMTP_PASSWORD', lookup);
  if (!!username !== !!password)
    invalid(
      'STATUS_PAGE_SMTP_USERNAME',
      'a username needs STATUS_PAGE_SMTP_PASSWORD_FILE or _ENV, and the reverse',
    );
  const token_key = resolve('STATUS_PAGE_SUBSCRIBER_TOKEN_KEY', lookup);
  if (!token_key)
    throw new Error(
      'STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_FILE or STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV is required',
    );
  if (Buffer.byteLength(token_key.expose()) < 32)
    invalid('STATUS_PAGE_SUBSCRIBER_TOKEN_KEY', 'must be at least 32 bytes');
  const list = get('STATUS_PAGE_MAIL_RECIPIENT_DOMAINS')
    ?.split(',')
    .map((d) => d.trim().replace(/^\.+/, '').toLowerCase())
    .filter(Boolean);
  if (test_mode && list)
    for (const d of list)
      if (!RecipientGuard.testDomainsOnly().permits(`x@${d}`))
        invalid(
          'STATUS_PAGE_MAIL_RECIPIENT_DOMAINS',
          `${d} is not a reserved test domain, and test mode is on`,
        );
  return {
    public_url,
    from,
    smtp: {
      host,
      port,
      tls: tls as TlsMode,
      username,
      password,
      timeout: 30000,
    },
    token_key,
    guard: new RecipientGuard(
      list ?? (test_mode ? RESERVED_TEST_DOMAINS : null),
    ),
    test_mode,
    max_attempts: Math.min(
      50,
      Math.max(1, number('STATUS_PAGE_MAIL_MAX_ATTEMPTS', 5)),
    ),
    backoff_base: 60000,
    backoff_cap: 3600000,
    poll_interval:
      Math.max(1, number('STATUS_PAGE_MAIL_POLL_SECONDS', 5)) * 1000,
    batch_size: 20,
    lease: 120000,
  };
}
