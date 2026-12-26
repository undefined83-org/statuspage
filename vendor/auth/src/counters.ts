import { AuthError } from './errors.ts';
import { json, type AuthResponse } from './response.ts';

const LOGIN_ERRORS = [
  'invalid_login_state', 'login_expired', 'provider_denied', 'provider_error',
  'login_failed', 'provider_unavailable', 'provider_response_invalid',
  'id_token_missing', 'id_token_invalid', 'invalid_token', 'provider_cannot_identify',
] as const;
const PASSWORD_ERRORS = [
  'username_invalid', 'username_taken', 'password_too_short', 'password_too_long',
  'invalid_credentials', 'too_many_attempts', 'credentials_changed',
] as const;

type LoginError = typeof LOGIN_ERRORS[number];
type PasswordError = typeof PASSWORD_ERRORS[number];
export type AuthCounterName =
  | 'login.start' | 'login.callback.success' | `login.callback.${LoginError}`
  | 'session.issued' | 'session.valid' | 'session.missing' | 'session.invalid'
  | 'session.expired' | 'session.revoked' | 'session.revoke.success'
  | 'password.signup.success' | 'password.signin.success' | 'password.recover.success'
  | 'password.change.success' | 'password.set.success' | 'password.recovery_key.success'
  | `password.${PasswordError}` | 'pending.issued' | 'pending.read';

const NAMES: ReadonlySet<string> = new Set<AuthCounterName>([
  'login.start', 'login.callback.success', ...LOGIN_ERRORS.map(code => `login.callback.${code}` as const),
  'session.issued', 'session.valid', 'session.missing', 'session.invalid',
  'session.expired', 'session.revoked', 'session.revoke.success',
  'password.signup.success', 'password.signin.success', 'password.recover.success',
  'password.change.success', 'password.set.success', 'password.recovery_key.success',
  ...PASSWORD_ERRORS.map(code => `password.${code}` as const), 'pending.issued', 'pending.read',
]);

export interface AuthCounterSnapshot {
  since: string;
  counts: Record<string, number>;
}

export interface AuthCounters {
  count(name: AuthCounterName): void;
  snapshot(): AuthCounterSnapshot;
}

/** In-process counts, reset on process restart. Share one instance across auth helpers. */
export function authCounters(options: { now?: () => number } = {}): AuthCounters {
  const since = new Date((options.now ?? (() => Date.now()))()).toISOString();
  const counts = new Map<AuthCounterName, number>();
  return {
    count(name) {
      // Also enforce the vocabulary for JavaScript callers and untrusted AuthError codes.
      if (NAMES.has(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
    },
    snapshot: () => ({ since, counts: Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) }),
  };
}

export function countersResponse(counters: Pick<AuthCounters, 'snapshot'>, options: { revision?: string } = {}): AuthResponse {
  return json(200, { ...counters.snapshot(), ...(options.revision !== undefined ? { revision: options.revision } : {}) });
}

/** Internal: telemetry must never replace an auth result, even with a throwing sink. */
export function countOutcome(counters: AuthCounters, name: AuthCounterName): void {
  try {
    const result: unknown = counters.count(name);
    // Be defensive about async sinks passed from JavaScript or structurally typed callers.
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch { /* Auth results take precedence over telemetry. */ }
}

/** Internal: leave the original function untouched when counters are omitted. */
export function counted<A extends unknown[], R>(
  counters: AuthCounters | undefined,
  success: AuthCounterName,
  prefix: 'login.callback' | 'password',
  operation: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  if (!counters) return operation;
  return async (...args) => {
    let result: R;
    try {
      result = await operation(...args);
    } catch (error) {
      // Custom providers/stores may throw arbitrary codes. Never expose those.
      if (error instanceof AuthError) {
        const name = `${prefix}.${error.code}`;
        const codes: readonly string[] = prefix === 'password' ? PASSWORD_ERRORS : LOGIN_ERRORS;
        if (codes.includes(error.code)) countOutcome(counters, name as AuthCounterName);
      }
      throw error;
    }
    countOutcome(counters, success);
    return result;
  };
}
