import type { Queryable } from './db.ts';

export type PageEvent = {
  page_id: string;
  kind: string;
  id: string;
  slug: string;
  op: string;
};

// Send IDs and the slug on the same transaction as the write. The subscriber
// reads the current entity and renders it without sending its body in NOTIFY.
export async function notify_page_event(db: Queryable, event: PageEvent): Promise<void> {
  await db.query("SELECT pg_notify('page_events',$1)", [JSON.stringify(event)]);
}
