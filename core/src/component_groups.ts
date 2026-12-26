import { one, type Queryable } from './db.ts';

export async function upsert_component_group(db: Queryable, pageId: string, name: string): Promise<string> {
  const { id } = await one<{ id: string }>(db, `
    INSERT INTO component_groups (page_id, name) VALUES ($1, $2)
    ON CONFLICT (page_id, name) DO UPDATE SET name = EXCLUDED.name
    RETURNING id`, [pageId, name]);
  return id;
}
