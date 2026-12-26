// The one Postgres entry point for web, service and the CLI.
import pg from 'pg';
export type Queryable = pg.Pool | pg.PoolClient;
export type PoolOptions = {
  /** Server-side cap per statement; default 30 s, 0 turns it off (migrations, admin imports). */
  statementTimeoutMs?: number;
  /** A session idle inside an open transaction this long is ended by the server; default 30 s. */
  idleInTransactionMs?: number;
  max?: number;
  connectionTimeoutMs?: number;
  /** Connection errors: idle clients, and clients killed while checked out. */
  onError?: (error: unknown) => void;
};
// statementTimeoutMs bounds each query server-side, so a stuck read is cancelled
// instead of holding a pool connection after its request has gone (status-page#40).
export function createPool(connectionString = process.env.DATABASE_URL, options: PoolOptions = {}): pg.Pool {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const finite = (ms: number | undefined, fallback: number) => ((ms ?? fallback) > 0 ? ms ?? fallback : undefined);
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? Number(process.env.DATABASE_POOL_MAX ?? 10),
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    statement_timeout: finite(options.statementTimeoutMs, 30_000),
    idle_in_transaction_session_timeout: finite(options.idleInTransactionMs, 30_000),
  });
  const onError = options.onError ?? reportConnectionError;
  // An idle connection dropped by a restart or failover must not crash the process.
  pool.on('error', onError);
  // pg detaches the pool's listener while a client is checked out, so a backend killed
  // mid-checkout (57P01 failover, 25P03 idle in a transaction) emits "error" on the client.
  pool.on('connect', client => client.on('error', onError));
  return pool;
}
// Core has no logger: the default reports only a SQLSTATE-shaped code, never error text.
function reportConnectionError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  process.emitWarning('postgres_connection_error', {
    code: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'other',
  });
}
export async function connect(connectionString: string): Promise<pg.Pool> {
  const pool = createPool(connectionString);
  try { await pool.query('SELECT 1'); return pool; } catch (error) { await pool.end(); throw error; }
}
// A client marked broken is destroyed on release instead of returning to the pool.
const brokenClients = new WeakMap<pg.PoolClient, Error>();
export async function withClient<T>(db: Queryable, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  if ('release' in db) return fn(db);
  const client = await db.connect();
  try { return await fn(client); } finally { client.release(brokenClients.get(client)); }
}
// Preserve an enclosing transaction when a domain operation receives a client.
// SAVEPOINT outside a transaction fails with 25P01 without changing session state.
let savepointSequence = 0;
export async function tx<T>(db: Queryable, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  return withClient(db, async client => {
    let nested = false;
    const savepoint = `status_page_tx_${++savepointSequence}`;
    if ('release' in db) {
      try { await client.query(`SAVEPOINT ${savepoint}`); nested = true; }
      catch (error) { if ((error as {code?: string}).code !== '25P01') throw error; }
    }
    if (!nested) await client.query('BEGIN');
    try {
      const result = await fn(client);
      await client.query(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK');
        if (nested) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (rollbackError) {
        // The connection is unusable (dead socket, aborted transaction): destroy it on
        // release instead of pooling it, and keep the original error. A nested caller's
        // own tx fails on its next statement and its release destroys the client.
        brokenClients.set(client, rollbackError instanceof Error ? rollbackError : new Error('rollback_failed'));
      }
      throw error;
    }
  });
}
export class RowNotFound extends Error {
  readonly code = 'RowNotFound';
  constructor() { super('no rows returned by a query that expected to return at least one row'); }
}
export async function one<T extends pg.QueryResultRow>(db: Queryable, sql: string, values: unknown[] = []): Promise<T> {
  const { rows } = await db.query<T>(sql, values);
  if (!rows.length) throw new RowNotFound();
  return rows[0];
}
