import { MetricCreateRequest, MetricPatchRequest } from "../contract/schemas";
import { tx, type Queryable } from "./db";
import { body, HttpError, json, text, one, notFound } from "./http";
import { notify, record } from "./mutations";

const headers = { "cache-control": "private, no-store" };
const day = 24 * 60 * 60 * 1000;
const retention = 28 * day;
const futureAllowance = 5 * 60 * 1000;

function invalid(message: string): never {
  throw new HttpError(400, message);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function settings(input: Record<string, unknown>, previous: Record<string, unknown>) {
  const name = Object.hasOwn(input, "name") ? input.name : previous.name;
  const suffix = Object.hasOwn(input, "suffix") ? input.suffix : previous.suffix;
  const decimals = Object.hasOwn(input, "decimal_places") ? input.decimal_places : previous.decimal_places;
  const min = Object.hasOwn(input, "y_axis_min") ? input.y_axis_min : previous.y_axis_min;
  const max = Object.hasOwn(input, "y_axis_max") ? input.y_axis_max : previous.y_axis_max;
  if (typeof name !== "string" || !name.length || [...name].length > 100 || name.includes("\0"))
    invalid("name must be 1–100 characters and contain no NUL");
  if (typeof suffix !== "string" || [...suffix].length > 20 || suffix.includes("\0"))
    invalid("suffix must be at most 20 characters and contain no NUL");
  if (!finite(decimals) || !Number.isInteger(decimals) || decimals < 0 || decimals > 4)
    invalid("decimal_places must be an integer from 0 to 4");
  if ((min !== null && !finite(min)) || (max !== null && !finite(max)))
    invalid("y_axis_min and y_axis_max must be finite numbers or null");
  if (min !== null && max !== null && min >= max)
    invalid("y_axis_min must be less than y_axis_max");
  const visible = input.show_on_page ?? previous.show_on_page ?? false;
  return [name, suffix, decimals, min, max, visible];
}

function points(data: unknown, now: number) {
  const batch = Array.isArray(data) ? data : [data];
  if (batch.length < 1 || batch.length > 3000)
    invalid("data must contain 1–3000 points");
  const values = new Map<number, number>();
  for (const point of batch) {
    if (!point || typeof point !== "object" || Array.isArray(point) ||
        !("timestamp" in point) || !finite(point.timestamp))
      invalid("Each point must have a finite Unix timestamp in seconds");
    if (!("value" in point) || !finite(point.value)) invalid("Each point value must be a finite number");
    const at = point.timestamp * 1000;
    if (at < now - retention) invalid("Point timestamp must be within the last 28 days");
    if (at > now + futureAllowance) invalid("Point timestamp must be at most 5 minutes in the future");
    values.set(new Date(at).getTime(), point.value);
  }
  return { count: batch.length, values };
}

function rangeTime(value: string | null, fallback: number, field: string) {
  if (value === null) return fallback;
  const match = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  const time = Date.parse(value);
  if (!match || !Number.isFinite(time) ||
      new Date(match[1]).toJSON()?.slice(0, 10) !== match[1])
    invalid(`${field} must be an ISO date or timestamp with a time zone`);
  return time;
}

export async function metricAdmin(
  db: Queryable,
  request: Request,
  url: URL,
  verb: string,
  resource: "page" | "metric" | "data",
  id: string,
  actor: string,
): Promise<Response> {
  if (resource === "page") {
    if (verb === "GET") {
      const { rows } = await db.query(`
        SELECT m.*, p.ts AS last_ts, p.value AS last_value
        FROM pages
        LEFT JOIN metrics m ON m.page_id=pages.id
        LEFT JOIN LATERAL (
          SELECT ts, value FROM metric_points WHERE metric_id=m.id
          ORDER BY ts DESC LIMIT 1
        ) p ON true
        WHERE pages.id=$1 ORDER BY m.name, m.id`, [id]);
      if (!rows.length) notFound("page");
      const metrics = rows[0].id === null ? [] : rows.map(({ last_ts, last_value, ...metric }) => ({
        ...metric, last_point: last_ts === null ? null : { ts: last_ts, value: last_value },
      }));
      return json(metrics, 200, headers);
    }

    const parsed = MetricCreateRequest.safeParse(await body(request, 16 * 1024));
    if (!parsed.success) invalid("Invalid metric settings");
    const input = parsed.data;
    const config = settings(input, { suffix: "", decimal_places: 0, y_axis_min: null, y_axis_max: null });
    return tx(db, async (c) => {
      const page = await one(c, "SELECT id, slug FROM pages WHERE id=$1 FOR KEY SHARE", [id], "page");
      const { rows: [metric] } = await c.query(`
        INSERT INTO metrics (page_id, name, suffix, decimal_places, y_axis_min, y_axis_max, show_on_page)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [id, ...config]);
      await record(c, id, actor, "create", "metric", metric.id, null, metric);
      if (metric.show_on_page) await notify(c, id, metric.id, page.slug, "metric", "insert");
      return json(metric, 201, headers);
    });
  }

  const lookup = "SELECT * FROM metrics WHERE id=$1";
  if (verb === "GET") {
    await one(db, lookup, [id], "metric");
    const to = rangeTime(url.searchParams.get("to"), Date.now(), "to");
    const from = rangeTime(url.searchParams.get("from"), to - day, "from");
    if (from > to || to - from > retention)
      invalid("from must be at or before to, with a range of at most 28 days");
    const { rows } = await db.query(`
      SELECT ts, value FROM metric_points WHERE metric_id=$1
        AND ts BETWEEN $2 AND $3 ORDER BY ts LIMIT 10000`, [id, new Date(from), new Date(to)]);
    return json(rows, 200, headers);
  }

  // Confirm existence before reading the body, then lock the row before mutating.
  await one(db, lookup, [id], "metric");
  const input = verb === "DELETE" ? {} : await body(request);
  return tx(db, async (c) => {
    const metric = await one(c, lookup + " FOR UPDATE", [id], "metric");
    if (verb === "DELETE") {
      await c.query("DELETE FROM metrics WHERE id=$1", [id]);
      await record(c, metric.page_id, actor, "delete", "metric", id, metric, null);
      if (metric.show_on_page) {
        const { slug } = await one(c, "SELECT slug FROM pages WHERE id=$1", [metric.page_id], "page");
        await notify(c, metric.page_id, id, slug, "metric", "delete");
      }
      return text("", 204, headers);
    }
    if (resource === "metric") {
      const parsed = MetricPatchRequest.safeParse(input);
      if (!parsed.success) invalid("Invalid metric settings");
      const { rows: [updated] } = await c.query(`
        UPDATE metrics SET name=$2, suffix=$3, decimal_places=$4, y_axis_min=$5,
          y_axis_max=$6, show_on_page=$7, updated_at=now() WHERE id=$1 RETURNING *`, [id, ...settings(parsed.data, metric)]);
      await record(c, metric.page_id, actor, "update", "metric", id, metric, updated);
      if (metric.show_on_page || updated.show_on_page) {
        const { slug } = await one(c, "SELECT slug FROM pages WHERE id=$1", [metric.page_id], "page");
        await notify(c, metric.page_id, id, slug, "metric", "update");
      }
      return json(updated, 200, headers);
    }

    const now = Date.now();
    const { count, values } = points(input.data, now);
    await c.query(`
      INSERT INTO metric_points (metric_id, page_id, ts, value)
      SELECT $1, $2, ts, value
      FROM unnest($3::timestamptz[], $4::double precision[]) AS p(ts, value)
      ON CONFLICT (metric_id, ts) DO UPDATE SET value=excluded.value`,
      [id, metric.page_id, Array.from(values.keys(), (at) => new Date(at)), [...values.values()]]);
    await c.query("DELETE FROM metric_points WHERE metric_id=$1 AND ts < $2",
      [id, new Date(now - retention)]);
    await record(c, metric.page_id, actor, "submit_data", "metric", id, null, { count });
    // No notify: points arrive on a schedule, and each notification empties the whole page cache. The cache's ttl covers them.
    return json({ accepted: count }, 201, headers);
  });
}
