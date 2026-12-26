// Gives a failed background pass a meaning without logging the error's own text (status-page#77,
// structured-logging rule 3). node-postgres and pg-pool throw plain `Error`s with no code when a
// connection drops or the pool cannot connect, so `safeErr` could only say `{category:"error"}`.
// Their messages are compared with literals here, never copied, and the result is a TrustedError
// whose message holds only constants: `<stage>_<reason>`.
import { TrustedError } from './safe-err.ts';

/** Fixed node-postgres / pg-pool messages (pg 8, pg-pool 3) and the reason each one logs as. */
const PG_REASONS = new Map<string, string>([
  ['Connection terminated unexpectedly', 'db_connection_lost'],
  ['Connection terminated', 'db_connection_lost'],
  ['Client has encountered a connection error and is not queryable', 'db_connection_lost'],
  ['Client was closed and is not queryable', 'db_connection_lost'],
  ['Connection terminated due to connection timeout', 'db_connect_timeout'],
  ['timeout exceeded when trying to connect', 'db_pool_timeout'],
  ['Query read timeout', 'db_query_timeout'],
  ['Cannot use a pool after calling end on the pool', 'db_pool_ended'],
]);

/** The reason for `err`: a known database failure, or `failed` when nothing safe identifies it. */
export function reasonOf(err: unknown): string {
  if (TrustedError.record(err)) return 'failed';
  if (err instanceof Error && Object.getPrototypeOf(err) === Error.prototype) {
    const reason = PG_REASONS.get(err.message);
    if (reason) return reason;
  }
  return 'failed';
}

/** Wraps `err` as `<stage>_<reason>`, keeping it as the cause so its code, category and type still log. */
export function explain(stage: string, err: unknown): TrustedError {
  return new TrustedError(`${stage}_${reasonOf(err)}`, { cause: err });
}
