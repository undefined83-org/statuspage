// The one Postgres entry point for web, service and the CLI.
import pg from 'pg';
export type Queryable = pg.Pool | pg.PoolClient;
// statementTimeoutMs bounds each query server-side, so a stuck read is cancelled
// instead of holding a pool connection after its request has gone (status-page#40).
export function createPool(
  connectionString = process.env.DATABASE_URL,
  options: { statementTimeoutMs?: number; max?: number; connectionTimeoutMs?: number } = {},
): pg.Pool {
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const statement_timeout = options.statementTimeoutMs && options.statementTimeoutMs > 0 ? options.statementTimeoutMs : undefined;
  return new pg.Pool({
    connectionString,
    max: options.max ?? Number(process.env.DATABASE_POOL_MAX ?? 10),
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    statement_timeout,
  });
}
export async function connect(connectionString: string): Promise<pg.Pool> {
  const pool = createPool(connectionString);
  try { await pool.query('SELECT 1'); return pool; } catch (error) { await pool.end(); throw error; }
}
export async function withClient<T>(db: Queryable, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  if ('release' in db) return fn(db);
  const client = await db.connect();
  try { return await fn(client); } finally { client.release(); }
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
      await client.query(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}` : 'ROLLBACK').catch(() => {});
      if (nested) await client.query(`RELEASE SAVEPOINT ${savepoint}`).catch(() => {});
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
