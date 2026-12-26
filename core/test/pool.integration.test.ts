// pg detaches the pool's "error" listener while a client is checked out. Without the
// per-client listener these events are unhandled: Node exits, and vitest fails the run.
import {describe,it,expect,afterAll} from 'vitest';
import {createPool,tx} from '../src/db.ts';
import {database} from './database.ts';

const {pool,url}=database(false);
const admin=createPool(url);
afterAll(()=>admin.end());
const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const selectOne=async()=>(await pool.query('SELECT 1 AS one')).rows[0].one;

describe('pool resilience',()=>{
  it('survives the server killing an idle client (57P01)',async()=>{
    const held=await pool.connect();
    const pid=(await held.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    held.release();
    await admin.query('SELECT pg_terminate_backend($1)',[pid]);
    await pause(200);
    expect(await selectOne()).toBe(1);
  });
  it('survives the server killing a checked-out client (57P01)',async()=>{
    const held=await pool.connect();
    const pid=(await held.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await admin.query('SELECT pg_terminate_backend($1)',[pid]);
    await pause(200);
    await expect(held.query('SELECT 1')).rejects.toThrow();
    held.release(true);
    expect(await selectOne()).toBe(1);
  });
  it('survives a checked-out client idle in a transaction too long (25P03)',async()=>{
    const held=await pool.connect();
    await held.query("SET idle_in_transaction_session_timeout = '200ms'");
    await held.query('BEGIN');
    await pause(800);
    await expect(held.query('SELECT 1')).rejects.toThrow();
    held.release(true);
    expect(await selectOne()).toBe(1);
  });
  it('defaults to finite statement and idle-in-transaction timeouts, and 0 turns the cap off',async()=>{
    const show=async(db:typeof pool,name:string)=>(await db.query(`SHOW ${name}`)).rows[0][name];
    expect(await show(pool,'statement_timeout')).toBe('30s');
    expect(await show(pool,'idle_in_transaction_session_timeout')).toBe('30s');
    const unbounded=createPool(url,{statementTimeoutMs:0});
    try{expect(await show(unbounded,'statement_timeout')).toBe('0');}finally{await unbounded.end();}
  });
  it('destroys a client whose ROLLBACK failed and keeps the original error',async()=>{
    await expect(tx(pool,c=>c.query('SELECT pg_terminate_backend(pg_backend_pid())'))).rejects.toMatchObject({code:'57P01'});
    for(let i=0;i<12;i++)expect(await selectOne()).toBe(1);
  });
  it('destroys the client when a nested rollback fails inside an outer transaction',async()=>{
    await expect(tx(pool,outer=>tx(outer,inner=>inner.query('SELECT pg_terminate_backend(pg_backend_pid())')))).rejects.toMatchObject({code:'57P01'});
    for(let i=0;i<12;i++)expect(await selectOne()).toBe(1);
  });
  it('never pools a live client whose ROLLBACK failed (no 25P02 on the next query)',async()=>{
    const single=createPool(url,{max:1});
    try{
      const failure=tx(single,async c=>{
        // The socket stays up but ROLLBACK never reaches the server: the session is still
        // inside the aborted transaction when the client is released.
        const query=c.query.bind(c) as (...args:unknown[])=>unknown;
        (c as unknown as {query:unknown}).query=(...args:unknown[])=>args[0]==='ROLLBACK'?Promise.reject(new Error('rollback_lost')):query(...args);
        await c.query('SELECT 1/0');
      });
      await expect(failure).rejects.toMatchObject({code:'22012'});
      expect((await single.query('SELECT 1 AS one')).rows[0].one).toBe(1);
    }finally{await single.end();}
  });
});
