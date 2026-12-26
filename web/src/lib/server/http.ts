import type { Queryable } from "./db";
import { randomUUID } from "node:crypto";
export class HttpError extends Error {
  constructor(
    public status: number,
    message = "",
    public code = "invalid_request",
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}
export function text(
  body = "",
  status = 200,
  headers: HeadersInit = {},
): Response {
  const h = new Headers(headers);
  if (body && !h.has("content-type"))
    h.set("content-type", "text/plain; charset=utf-8");
  return new Response(body || null, { status, headers: h });
}
export function json(
  body: unknown,
  status = 200,
  headers: HeadersInit = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...Object.fromEntries(new Headers(headers)),
    },
  });
}
export function apiError(e: unknown): Response {
  const err =
    e instanceof HttpError
      ? e
      : new HttpError(503, "Source unavailable", "source_unavailable");
  return json(
    {
      error: {
        code: err.code,
        message: err.message,
        request_id: randomUUID(),
        // A withdrawn incident stays withdrawn; only an in-flight key is worth retrying.
        retryable:
          err.status === 409
            ? err.code === "idempotency_in_progress"
            : [429, 500, 503].includes(err.status),
      },
    },
    err.status,
    { "cache-control": "private, no-store", ...err.headers },
  );
}
export const uuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(v);
export async function body(
  request: Request,
  max = 2 * 1024 * 1024,
): Promise<Record<string, any>> {
  if (
    !/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    throw new HttpError(
      415,
      "Expected request with `Content-Type: application/json`",
    );
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "Invalid JSON");
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) {
        await reader.cancel();
        throw new HttpError(
          413,
          "Failed to buffer the request body: length limit exceeded",
        );
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, "Invalid JSON");
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw 0;
    return parsed;
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
}
export function required(
  value: unknown,
  name: string,
): asserts value is string {
  if (typeof value !== "string")
    throw new HttpError(
      422,
      `Failed to deserialize the JSON body into the target type: missing or invalid field \`${name}\``,
    );
}

/** An optional number; null and undefined mean "use the default". */
export function within(value: number | null | undefined, name: string, min: number, max: number) {
  if (value != null && (value < min || value > max))
    throw new HttpError(400, `${name} must be from ${min} to ${max}`);
}

export const notFound = (name: string): never => {
  throw new HttpError(404, `${name} not found`);
};
export async function one(db: Queryable, sql: string, args: unknown[], name: string) {
  return (await db.query(sql, args)).rows[0] ?? notFound(name);
}

// A deadlock or serialization failure aborted this transaction and nothing was
// written; the same request can be sent again (e.g. a write racing a page delete).
export function retryable(e: unknown) {
  const code = (e as { code?: unknown } | null)?.code;
  return code === "40P01" || code === "40001";
}
