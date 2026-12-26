/**
 * A failure the caller should turn into an HTTP response. `code` is from a
 * closed set so pages and logs never carry raw provider text.
 */
export class AuthError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

/**
 * True when the failure is the provider's (unreachable, rate-limited, or an
 * unreadable answer: status 5xx), not a refusal of this user or token. Keep the
 * session and retry later; only a refusal should end it.
 */
export function isProviderFault(error: unknown): boolean {
  return error instanceof AuthError && error.status >= 500;
}

export function ensure(condition: unknown, status: number, code: string): asserts condition {
  if (!condition) throw new AuthError(status, code);
}
