import type { Queryable } from './db';
import type { PublicMetric } from '../public-metric';

// Bound page work even for high-frequency series. Each bucket is a backwards
// index lookup using (metric_id, ts), without scanning the full point history.
export async function publicMetrics(db: Queryable, pageId: string): Promise<PublicMetric[]> {
  const result = await db.query(`
    WITH visible AS (
      SELECT id, name, suffix, decimal_places, y_axis_min, y_axis_max
      FROM metrics WHERE page_id = $1 AND show_on_page IS TRUE
      ORDER BY name, id LIMIT 12
    )
    SELECT m.name, m.suffix, m.decimal_places, m.y_axis_min, m.y_axis_max,
      ARRAY(
        SELECT json_build_object('at', point.ts, 'value', point.value, 'hour', hours.n)
        FROM generate_series(23, 0, -1) AS hours(n)
        CROSS JOIN LATERAL (
          SELECT ts, value FROM metric_points
          WHERE metric_id = m.id AND page_id = $1
            AND ts > now() - (hours.n + 1) * interval '1 hour'
            AND ts <= now() - hours.n * interval '1 hour'
          ORDER BY ts DESC LIMIT 1
        ) point
        ORDER BY hours.n DESC
      ) AS samples
    FROM visible m ORDER BY m.name, m.id`, [pageId]);
  return result.rows;
}
