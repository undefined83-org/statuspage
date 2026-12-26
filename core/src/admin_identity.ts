import { one, type Queryable } from './db.ts';
export interface AdminUser { user_id: string; email: string | null; name: string | null; is_admin: boolean; session_epoch: number }
const COLS = 'user_id,email,name,is_admin,session_epoch';
export async function upsert_from_login(db: Queryable, user_id: string, email: string | null, name: string | null): Promise<AdminUser> {
  return one<AdminUser>(db, `INSERT INTO admin_users (user_id,email,name) VALUES ($1,$2,$3)
    ON CONFLICT (user_id) DO UPDATE SET email=EXCLUDED.email,name=EXCLUDED.name,updated_at=now() RETURNING ${COLS}`,[user_id,email,name]);
}
export async function get(db: Queryable, user_id: string): Promise<AdminUser | null> {
  return (await db.query<AdminUser>(`SELECT ${COLS} FROM admin_users WHERE user_id=$1`,[user_id])).rows[0] ?? null;
}
export async function set_admin(db: Queryable, user_id: string, is_admin: boolean): Promise<void> {
  await db.query(is_admin ? 'UPDATE admin_users SET is_admin=true,updated_at=now() WHERE user_id=$1'
    : 'UPDATE admin_users SET is_admin=false,session_epoch=session_epoch+1,updated_at=now() WHERE user_id=$1',[user_id]);
}
export async function bump_session_epoch(db: Queryable, user_id: string): Promise<number> {
  return (await one<{session_epoch:number}>(db,'UPDATE admin_users SET session_epoch=session_epoch+1,updated_at=now() WHERE user_id=$1 RETURNING session_epoch',[user_id])).session_epoch;
}
export async function grant_admin(db: Queryable, user_id: string): Promise<boolean> {
  return (await one<{inserted:boolean}>(db,`INSERT INTO admin_users (user_id,is_admin) VALUES ($1,true)
    ON CONFLICT (user_id) DO UPDATE SET is_admin=true,updated_at=now() RETURNING (xmax=0) AS inserted`,[user_id])).inserted;
}
export async function list(db: Queryable): Promise<AdminUser[]> {
  return (await db.query<AdminUser>(`SELECT ${COLS} FROM admin_users ORDER BY is_admin DESC,user_id`)).rows;
}
