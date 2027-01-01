// Subscriber CSV export and import (status-page#32).
//
// Export: the page's roster as CSV, every state, oldest id first.
// Import: new addresses only, each as a pending page-wide subscription with
// the same confirmation mail the public form sends. An import never confirms
// an address and never touches one already on the page, including addresses
// that unsubscribed: consent comes from the address's own confirmation.
import { CsvError, parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { normalizeEmail, verifyEventKey } from "@status-page/core/notify";
import type { Queryable } from "./db";
import { tx } from "./db";
import { HttpError, one } from "./http";
import { mediaTypeOf } from "./media-type";
import { record } from "./mutations";

export const IMPORT_MAX_ROWS = 1000;
export const IMPORT_MAX_BYTES = 512 * 1024;
const EXPORT_BATCH = 1000;
const HEADER = ["id", "email", "state", "scope", "created_at"];

// A cell a spreadsheet would run as a formula, also after leading blanks or
// line breaks, gets one more leading apostrophe (OWASP CSV injection), also when
// it already starts with apostrophes, so removing exactly one on import gives
// back the value.
const FORMULA = /^'*[\t\r\n]|^'*[ \t\r\n]*[=+\-@]/;
export const unescapeCell = (value: string) =>
  value.startsWith("'") && FORMULA.test(value) ? value.slice(1) : value;

export function toCsv(rows: string[][]): string {
  return stringify(rows, {
    record_delimiter: "windows",
    // By default only the record delimiter is quoted, so a lone CR or LF would
    // start a new row, past the apostrophe.
    quoted_match: /[\r\n]/,
    cast: { string: (v) => (FORMULA.test(v) ? `'${v}` : v) },
  });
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
  const lines = [HEADER];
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
      lines.push([r.id, r.email, r.state, r.scope.join(";"), r.created_at]);
    if (rows.length < EXPORT_BATCH) break;
    cursor = rows.at(-1)!.id;
  }
  const safeSlug =
    page.slug.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
    "page";
  return new Response(toCsv(lines), {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="subscribers-${safeSlug}.csv"`,
      "cache-control": "no-store",
    },
  });
}

/**
 * RFC 4180 records, each with the file line it starts on. Rows may differ in
 * length, and only empty lines are skipped: a line of empty fields (`,`) or an
 * empty quoted field (`""`) is a record. Line breaks become LF first, so a file
 * may mix them and a CRLF inside quotes counts as one line.
 */
export function parseCsv(input: string): Array<{ line: number; fields: string[] }> {
  const records: Array<{ line: number; fields: string[] }> = [];
  let last = 0; // the line the latest complete record ends on
  try {
    parse(input.replace(/\r\n?/g, "\n"), {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      record_delimiter: "\n",
      on_record: (fields: string[], { lines }) => {
        last = lines;
        records.push({ line: lines - (fields.join(",").match(/\n/g)?.length ?? 0), fields });
        return null;
      },
    });
    return records;
  } catch (e) {
    if (!(e instanceof CsvError)) throw e;
    if (e.code === "CSV_QUOTE_NOT_CLOSED")
      throw new HttpError(400, `unterminated quoted field after line ${last}`);
    if (e.code === "CSV_INVALID_CLOSING_QUOTE")
      throw new HttpError(400, `unexpected text after a quoted field on line ${e.lines}`);
    if (e.code === "INVALID_OPENING_QUOTE")
      throw new HttpError(400, `quote inside an unquoted field on line ${e.lines}`);
    throw new HttpError(400, "malformed CSV");
  }
}

async function csvBody(request: Request): Promise<string> {
  if (mediaTypeOf(request.headers.get("content-type")) !== "text/csv")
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
    const raw = unescapeCell((r.fields[column] ?? "").trim());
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
