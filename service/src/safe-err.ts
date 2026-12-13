// safe-err.ts: copy verbatim into src/lib/server/ (SvelteKit) or next to the service's log.js (drop the types for plain JS).
// The serializer writes only fixed words from the lists below, integers in fixed ranges, and what a TrustedError
// recorded about itself when our code constructed it. It never writes text taken from an error, and does no I/O.
// To keep a new code, add it to a list in its own MR.

/** Postgres SQLSTATEs and Node, libuv and undici codes that name a failure. Anything else is logged as `other`. */
export const CODES = new Set([
  '23505', '23503', '23502', '23514', '23P01', '22001', '22P02', '25P02', '40001', '40P01', '42501', '42601', '42703',
  '42P01', '53100', '53200', '53300', '54000', '55P03', '57014', '57P01', '08000', '08001', '08003', '08006', '28P01', '3D000',
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOENT', 'EACCES', 'EEXIST', 'EMFILE', 'ENOSPC', 'EADDRINUSE', 'ABORT_ERR', 'ERR_INVALID_URL',
  'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED', 'UND_ERR_ABORTED',
]);
const SYSCALLS = new Set(['connect', 'getaddrinfo', 'read', 'write', 'open', 'close', 'listen', 'accept', 'spawn', 'unlink', 'mkdir', 'stat']);
const BUILTIN = new Map<object, string>([
  [Error.prototype, 'Error'], [TypeError.prototype, 'TypeError'], [RangeError.prototype, 'RangeError'],
  [SyntaxError.prototype, 'SyntaxError'], [ReferenceError.prototype, 'ReferenceError'], [URIError.prototype, 'URIError'],
  [EvalError.prototype, 'EvalError'], [AggregateError.prototype, 'AggregateError'],
]);

/** Our own errors. The message must be built only from constants and ids. Its class name, message and the stack
 *  frames where it was constructed are recorded in private fields, so nothing done to the object later changes them. */
export class TrustedError extends Error {
  readonly #type: string;
  readonly #message: string;
  readonly #frames: string;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.#type = new.target.name;
    this.#message = message;
    this.#frames = String(this.stack ?? '').split('\n').filter((l) => /^ {4}at /.test(l)).slice(0, 15).join('\n');
  }
  static record(err: unknown): { type: string; message: string; stack: string } | undefined {
    return typeof err === 'object' && err !== null && #type in err ? { type: err.#type, message: err.#message, stack: err.#frames } : undefined;
  }
}

const own = (o: object, k: string): unknown => (Object.hasOwn(o, k) ? (o as Record<string, unknown>)[k] : undefined);
const int = (v: unknown, min: number, max: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : undefined);

export function safeErr(err: unknown, depth = 0): Record<string, unknown> {
  try {
    const trusted = TrustedError.record(err);
    if (trusted) {
      const out: Record<string, unknown> = { category: 'trusted', ...trusted };
      const cause = (err as Error).cause;
      if (cause !== undefined && depth < 3) out.cause = safeErr(cause, depth + 1);
      return out;
    }
    if (!(err instanceof Error)) return { category: 'thrown_value' };
    const out: Record<string, unknown> = { category: 'error' };
    const type = BUILTIN.get(Object.getPrototypeOf(err));
    if (type) out.type = type;
    if (err instanceof DOMException && (err.code === 20 || err.code === 23)) out.category = err.code === 20 ? 'abort' : 'timeout';
    const code = own(err, 'code');
    if (typeof code === 'string' || typeof code === 'number') {
      out.code = CODES.has(String(code)) ? String(code) : 'other';
      if (out.category === 'error') out.category = /^[0-9][0-9A-Z]{4}$/.test(String(code)) ? 'database' : 'system';
    }
    const errno = int(own(err, 'errno'), -5000, 0), syscall = own(err, 'syscall');
    if (errno !== undefined) out.errno = errno;
    if (typeof syscall === 'string' && SYSCALLS.has(syscall)) out.syscall = syscall;
    const status = int(own(err, 'status'), 100, 599) ?? int(own(err, 'statusCode'), 100, 599);
    if (status !== undefined) { out.status = status; if (out.category === 'error') out.category = 'http'; }
    const cause = own(err, 'cause');
    if (cause !== undefined && depth < 3) out.cause = safeErr(cause, depth + 1);
    return out;
  } catch {
    return { category: 'unserializable' };
  }
}
