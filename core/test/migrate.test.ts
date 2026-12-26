import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, copyFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPool, run_migrations, revert_migrations, MIGRATIONS_DIR, load_migrations } from '../src/index.ts';
import { statements } from '../src/migrate.ts';
import { unindexed_foreign_keys } from './foreign_keys.ts';
const admin = createPool(process.env.TEST_DATABASE_URL ?? 'postgres://status@127.0.0.1:55426/postgres');
const name = `core_migrate_${randomUUID().replaceAll('-', '')}`;
const url = new URL(admin.options.connectionString!); url.pathname = `/${name}`;
const pool = createPool(url.href);
beforeAll(async () => { await admin.query(`CREATE DATABASE ${name}`); }, 30000);
afterAll(async () => { await pool.end(); await admin.query(`DROP DATABASE ${name}`); await admin.end(); });
async function subset(to: number) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'core-migrations-'));
  for (const file of await readdir(MIGRATIONS_DIR)) if (Number(file.slice(0, 4)) <= to) await copyFile(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
  return dir;
}
describe.sequential('SQLx migration compatibility (real Postgres)', () => {
  it('refuses rollback below the forward-only floor before connecting', async () => {
    const absent = createPool('postgres://nobody@127.0.0.1:1/x');
    for (const target of [0, 3, 4]) await expect(revert_migrations(absent, target)).rejects.toMatchObject({code:'BelowFloor',version:BigInt(target)});
    await absent.end();
  });
  it('uses the original SHA-384 bytes and all reversible pairs', async () => {
    const migrations = await load_migrations();
    const versions=migrations.filter(m=>m.direction==='up').map(m=>Number(m.version));
    // 0014 is reserved by the concurrent history MR. PostgreSQL/SQLx allow gaps.
    expect(versions).toEqual(Array.from({length:Math.max(...versions)},(_,i)=>i+1).filter(v=>v!==14||versions.includes(14)));
    for (const m of migrations) {
      expect(m.checksum).toEqual(createHash('sha384').update(m.sql).digest());
      if (m.version > 5n) expect(migrations.some(d => d.version === m.version && d.direction !== m.direction)).toBe(true);
    }
  });
  it('applies and revalidates existing SQLx rows without changing data', async () => {
    await run_migrations(pool);
    const { rows: [p] } = await pool.query("INSERT INTO pages (slug,name) VALUES ('keep','Keep') RETURNING id");
    const before = (await pool.query('SELECT * FROM _sqlx_migrations ORDER BY version')).rows;
    await run_migrations(pool);
    expect((await pool.query('SELECT * FROM _sqlx_migrations ORDER BY version')).rows).toEqual(before);
    expect((await pool.query('SELECT id FROM pages')).rows).toEqual([{id:p.id}]);
  });
  it('rejects pre-0005 and recovers by rolling forward, without leaking locks', async () => {
    const dir = await subset(4);
    try { await expect(run_migrations(pool, dir)).rejects.toMatchObject({code:'VersionMissing',version:5n}); }
    finally { await rm(dir, {recursive:true}); }
    await run_migrations(pool);
    expect((await pool.query("SELECT to_regclass('public.api_tokens')::text AS name")).rows[0].name).toBe('api_tokens');
  });
  it('reverts to 5 and upgrades again, preserving pages', async () => {
    await revert_migrations(pool,5);
    expect((await pool.query('SELECT max(version)::int AS n FROM _sqlx_migrations')).rows[0].n).toBe(5);
    const dir = await subset(5);
    try { await run_migrations(pool,dir); } finally { await rm(dir,{recursive:true}); }
    await run_migrations(pool);
    expect((await pool.query('SELECT slug FROM pages')).rows).toEqual([{slug:'keep'}]);
  });
  it('rejects dirty state before missing/checksum validation', async () => {
    await pool.query('UPDATE _sqlx_migrations SET success=false WHERE version=5');
    try { await expect(run_migrations(pool)).rejects.toMatchObject({code:'Dirty',version:5n}); }
    finally { await pool.query('UPDATE _sqlx_migrations SET success=true WHERE version=5'); }
  });
  it('rejects changed checksums', async () => {
    const dir = await subset(Infinity);
    await writeFile(path.join(dir,'0005_api_tokens.sql'),'-- changed');
    try { await expect(run_migrations(pool,dir)).rejects.toMatchObject({code:'VersionMismatch',version:5n}); }
    finally { await rm(dir,{recursive:true}); }
  });
  it('indexes every foreign key at head, and 0036 down brings back exactly the 12 unindexed ones', async () => {
    await run_migrations(pool);
    // A new foreign key without a usable index fails here (safe-migrations rule 14).
    expect(await unindexed_foreign_keys(pool)).toEqual([]);
    await revert_migrations(pool, 35);
    expect(await unindexed_foreign_keys(pool)).toHaveLength(12);
    await run_migrations(pool);
    expect(await unindexed_foreign_keys(pool)).toEqual([]);
  });
  it('runs a no-transaction file one statement at a time and rebuilds an INVALID index', async () => {
    await run_migrations(pool);
    const dir = await subset(Infinity);
    const next = 1 + Math.max(...(await load_migrations()).map(m => Number(m.version)));
    const file = `${String(next).padStart(4, '0')}_concurrent.up.sql`;
    // A unique index on duplicate values fails CONCURRENTLY and leaves it INVALID.
    await pool.query("INSERT INTO pages (slug,name) VALUES ('dup-a','Same'),('dup-b','Same')");
    await writeFile(path.join(dir, file), '-- no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS probe_name_idx ON pages(name);\nCREATE INDEX CONCURRENTLY IF NOT EXISTS probe_slug_idx ON pages(slug);\n');
    try {
      await expect(run_migrations(pool, dir)).rejects.toMatchObject({ code: 'ExecuteMigration', version: BigInt(next) });
      expect((await pool.query("SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='probe_name_idx'")).rows).toEqual([{ indisvalid: false }]);
      await pool.query("DELETE FROM pages WHERE slug='dup-b'");
      await run_migrations(pool, dir);
      expect((await pool.query("SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname LIKE 'probe_%' ORDER BY 1")).rows)
        .toEqual([{ relname: 'probe_name_idx', indisvalid: true }, { relname: 'probe_slug_idx', indisvalid: true }]);
    } finally {
      await rm(dir, { recursive: true });
      await pool.query('DROP INDEX IF EXISTS probe_name_idx; DROP INDEX IF EXISTS probe_slug_idx');
      await pool.query('DELETE FROM _sqlx_migrations WHERE version=$1', [next]);
      await pool.query("DELETE FROM pages WHERE slug LIKE 'dup-%'");
    }
    expect(statements('-- c\nA;\n-- x; y\nB ;  \n')).toEqual(['A', 'B']);
  });
  it('rolls back failed transactional migrations and their bookkeeping', async () => {
    const dir = await subset(Infinity);
    const next=1+Math.max(...(await load_migrations()).map(m=>Number(m.version)));
    await writeFile(path.join(dir,`${String(next).padStart(4,'0')}_fail.up.sql`),'CREATE TABLE should_rollback(id int); SELECT missing FROM nonexistent;');
    try { await expect(run_migrations(pool,dir)).rejects.toMatchObject({code:'ExecuteMigration',version:BigInt(next)}); }
    finally { await rm(dir,{recursive:true}); }
    expect((await pool.query("SELECT to_regclass('should_rollback') AS t")).rows[0].t).toBeNull();
    expect((await pool.query('SELECT count(*)::int AS n FROM _sqlx_migrations WHERE version=$1',[next])).rows[0].n).toBe(0);
  });
});
it('uses the SQLx session advisory lock and releases it on validation errors',async()=>{
 const {migration_lock_id}=await import('../src/migrate.ts');
 const client=await pool.connect(),db=(await client.query('SELECT current_database() AS name')).rows[0].name;
 const lock=migration_lock_id(db).toString();
 await client.query('SELECT pg_advisory_lock($1)',[lock]);
 const runner=run_migrations(pool);let finished=false;runner.then(()=>{finished=true;});
 await pool.query('SELECT pg_sleep(0.05)');expect(finished).toBe(false);
 await client.query('SELECT pg_advisory_unlock($1)',[lock]);await runner;
 // A checksum failure must not strand a locked connection in the Node pool.
 await pool.query('UPDATE _sqlx_migrations SET checksum=decode(\'00\',\'hex\') WHERE version=9');
 try {await expect(run_migrations(pool)).rejects.toMatchObject({code:'VersionMismatch',version:9n});expect((await client.query('SELECT pg_try_advisory_lock($1) AS locked',[lock])).rows[0].locked).toBe(true);}
 finally {
  await client.query('SELECT pg_advisory_unlock($1)',[lock]);client.release();
  const last=(await load_migrations()).find(m=>m.version===9n&&m.direction==='up')!;
  await pool.query('UPDATE _sqlx_migrations SET checksum=$1 WHERE version=9',[last.checksum]);
 }
});
