import {describe,it,expect} from 'vitest';
import {database,page} from './database.ts';
import {run_migrations,revert_migrations} from '../src/index.ts';
// 0013 down would put withdrawn incidents back on the public page, so it refuses
// while any exist and leaves the schema and the rows as they were (status-page#30).
describe('0013 incident withdrawal is reversible only without withdrawn incidents',()=>{
 const {pool}=database();
 it('refuses with a withdrawn incident, reverts and re-applies once there is none',async()=>{
  const p=await page(pool);
  const id=(await pool.query("INSERT INTO incidents (page_id,title) VALUES ($1,'not real') RETURNING id",[p.id])).rows[0].id;
  await expect(pool.query("UPDATE incidents SET withdrawn_at=now() WHERE id=$1",[id])).rejects.toThrow(/incidents_withdrawal_complete/);
  await pool.query("UPDATE incidents SET withdrawn_at=now(),withdrawn_by='token:x',withdrawn_reason='not real' WHERE id=$1",[id]);
  await expect(revert_migrations(pool,12)).rejects.toThrow(/migration 13/);
  expect((await pool.query('SELECT withdrawn_reason FROM incidents WHERE id=$1',[id])).rows[0].withdrawn_reason).toBe('not real');
  await pool.query('UPDATE incidents SET withdrawn_at=NULL,withdrawn_by=NULL,withdrawn_reason=NULL WHERE id=$1',[id]);
  await revert_migrations(pool,12);
  expect((await pool.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_name='incidents' AND column_name LIKE 'withdrawn%'")).rows[0].n).toBe(0);
  await run_migrations(pool);
  expect((await pool.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_name='incidents' AND column_name LIKE 'withdrawn%'")).rows[0].n).toBe(3);
 });
});
