// Subscriber CSV export and import (status-page#32).
//
// Export: the page's roster as CSV, every state, oldest id first.
// Import: new addresses only, each as a pending page-wide subscription with
// the same confirmation mail the public form sends. An import never confirms
// an address and never touches one already on the page, including addresses
// that unsubscribed: consent comes from the address's own confirmation.
import { normalizeEmail, verifyEventKey } from "@status-page/core/notify";
import type { Queryable } from "./db";
import { tx } from "./db";
import { HttpError, one } from "./http";
import { record } from "./mutations";

export const IMPORT_MAX_ROWS = 1000;
export const IMPORT_MAX_BYTES = 512 * 1024;
const EXPORT_BATCH = 1000;
const HEADER = ["id", "email", "state", "scope", "created_at"];

// A cell a spreadsheet would run as a formula gets one more leading
// apostrophe (OWASP CSV injection), also when it already starts with
// apostrophes, so the import's removal of exactly one gives back the value.
const FORMULA = /^'*[=+\-@\t\r]/;
function cell(value: string): string {
  const v = FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

/** GET /api/v1/pages/:id/subscribers/export?state= */
export async function exportSubscribers(
  db: Queryable,
  page_id: string,
  url: URL,
  columns: string,
): Promise<Response> {
  const page = await one(db, "SELECT slug FROM pages WHERE id=$1", [page_id], "page");
  const state = url.searchParams.get("state");
  if (state !== null && !["pending", "confirmed", "unsubscribed"].includes(state))
    throw new HttpError(400, "invalid subscriber state");
  const lines = [HEADER.join(",")];
  let cursor: string | null = null;
  for (;;) {
    const rows: Array<{ id: string; email: string; state: string; scope: string[]; created_at: string }> = (
      await db.query(
        `SELECT ${columns.replace("s.created_at,", `to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,`)}
         FROM subscribers s
         WHERE s.page_id=$1 AND ($2::text IS NULL OR s.state=$2)
           AND ($3::uuid IS NULL OR s.id>$3)
         ORDER BY s.id LIMIT $4`,
        [page_id, state, cursor, EXPORT_BATCH],
      )
    ).rows;
    for (const r of rows)
      lines.push([r.id, r.email, r.state, r.scope.join(";"), r.created_at].map(cell).join(","));
    if (rows.length < EXPORT_BATCH) break;
    cursor = rows.at(-1)!.id;
  }
  const safeSlug =
    page.slug.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
    "page";
  return new Response(lines.join("\r\n") + "\r\n", {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="subscribers-${safeSlug}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/**
 * RFC 4180 records, each with the file line it starts on; quoted fields may
 * hold commas, quotes and line breaks. Only empty lines are skipped: a line of
 * empty fields (`,`) or an empty quoted field (`""`) is a record.
 */
export function parseCsv(input: string): Array<{ line: number; fields: string[] }> {
  const records: Array<{ line: number; fields: string[] }> = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    closed = false, // a quoted field ended; only a separator may follow
    content = false, // the record holds anything, so it is not an empty line
    i = 0,
    line = 1,
    start = 1;
  const s = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const end = () => {
    row.push(field);
    if (content) records.push({ line: start, fields: row });
    (row = []), (field = ""), (closed = false), (content = false);
  };
  while (i < s.length) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') (field += '"'), (i += 2);
      else if (c === '"') (quoted = false), (closed = true), i++;
      else {
        if (c === "\n" || (c === "\r" && s[i + 1] !== "\n")) line++;
        (field += c), i++;
      }
      continue;
    }
    if (c === ",") row.push(field), (field = ""), (closed = false), (content = true), i++;
    else if (c === "\r" || c === "\n") {
      end();
      i += c === "\r" && s[i + 1] === "\n" ? 2 : 1;
      start = ++line;
    } else if (closed)
      throw new HttpError(400, `unexpected text after a quoted field on line ${line}`);
    else if (c === '"' && field === "") (quoted = true), (content = true), i++;
    else (field += c), (content = true), i++;
  }
  if (quoted) throw new HttpError(400, `unterminated quoted field starting on line ${start}`);
  if (content) end();
  return records;
}

async function csvBody(request: Request): Promise<string> {
  if (!/^text\/csv(?:;|$)/i.test(request.headers.get("content-type") ?? ""))
    throw new HttpError(415, "Expected request with `Content-Type: text/csv`");
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "empty CSV");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > IMPORT_MAX_BYTES) {
        await reader.cancel();
        throw new HttpError(413, `CSV larger than ${IMPORT_MAX_BYTES} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, "CSV must be UTF-8");
  }
}

/** POST /api/v1/pages/:id/subscribers/import (text/csv with an `email` column) */
export async function importSubscribers(
  db: Queryable,
  page_id: string,
  request: Request,
  actor: string,
): Promise<Response> {
  const records = parseCsv(await csvBody(request));
  const header = (records.shift()?.fields ?? []).map((h) => h.trim().toLowerCase());
  const column = header.indexOf("email");
  if (column < 0) throw new HttpError(400, "the first row must name an `email` column");
  if (records.length > IMPORT_MAX_ROWS)
    throw new HttpError(400, `at most ${IMPORT_MAX_ROWS} rows per import`);
  const emails = new Set<string>();
  const invalid: number[] = [];
  for (const r of records) {
    const raw = (r.fields[column] ?? "").trim().replace(/^'(?='*[=+\-@\t\r])/, "");
    try {
      emails.add(normalizeEmail(raw));
    } catch {
      invalid.push(r.line);
    }
  }
  // All or nothing: a file with a bad row imports no address.
  if (invalid.length)
    throw new HttpError(
      400,
      `invalid email address on line ${invalid.slice(0, 20).join(", ")}${invalid.length > 20 ? ` and ${invalid.length - 20} more` : ""}`,
      "invalid_email",
    );
  const result = await tx(db, async (c) => {
    const page = await one(c, "SELECT id,name,slug FROM pages WHERE id=$1 FOR KEY SHARE", [page_id], "page");
    const clock = (await c.query("SELECT now()::text AS at")).rows[0].at as string;
    const pref = { type: "page", component_ids: [] };
    // Existing rows, whatever their state, are left alone.
    const added = (
      await c.query(
        `INSERT INTO subscribers(page_id,email,pending_subscription,confirm_issued_at)
         SELECT $1, e, $3::jsonb, $4::timestamptz FROM unnest($2::text[]) e
         ON CONFLICT DO NOTHING RETURNING id`,
        [page_id, [...emails], pref, clock],
      )
    ).rows.map((r) => r.id as string);
    if (added.length)
      await c.query(
        `INSERT INTO notification_outbox(page_id,subscriber_id,kind,event_key,payload)
         SELECT $1, s, 'verify', $3, $4::jsonb FROM unnest($2::uuid[]) s ON CONFLICT DO NOTHING`,
        [
          page_id,
          added,
          verifyEventKey(clock),
          { page_name: page.name, page_slug: page.slug, components: [], whole_page: true, subscription_type: "page" },
        ],
      );
    const counts = { invited: added.length, existing: emails.size - added.length };
    await record(c, page_id, actor, "import", "subscriber", null, null, counts);
    return counts;
  });
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
