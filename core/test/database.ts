import {beforeAll,afterAll} from 'vitest';
import {randomUUID} from 'node:crypto';
import {createPool,run_migrations} from '../src/index.ts';
export function database(migrate=true) {
  const admin=createPool(process.env.TEST_DATABASE_URL??'postgres://status@127.0.0.1:55426/postgres');
  const name=`core_test_${randomUUID().replaceAll('-','')}`;
  const url=new URL(admin.options.connectionString!);url.pathname=`/${name}`;
  const pool=createPool(url.href);let created=false;
  beforeAll(async()=>{
    const version=(await admin.query('SHOW server_version_num')).rows[0].server_version_num;
    if(Number(version)<160000||Number(version)>=170000)throw Error(`Postgres 16 required, found ${version}`);
    await admin.query(`CREATE DATABASE ${name}`);created=true;
    if(migrate)await run_migrations(pool);
  },30000);
  afterAll(async()=>{await pool.end();if(created)await admin.query(`DROP DATABASE ${name}`);await admin.end();});
  return {pool,url:url.href};
}
export async function page(db:ReturnType<typeof createPool>) {
  const slug=`test-${randomUUID()}`;
  const id=(await db.query('INSERT INTO pages (slug,name) VALUES ($1,$1) RETURNING id',[slug])).rows[0].id as string;
  const component_id=(await db.query("INSERT INTO components (page_id,name) VALUES ($1,'API') RETURNING id",[id])).rows[0].id as string;
  const source_id=(await db.query("INSERT INTO status_sources (page_id,component_id,kind,interval_seconds) VALUES ($1,$2,'http',60) RETURNING id",[id,component_id])).rows[0].id as string;
  return {slug,id,component_id,source_id};
}
