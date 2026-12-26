import type { Queryable } from "./db";
import { database } from "./db";
import {
  frames_for,
  page_by_slug,
  resync,
  type PageEvent,
  type Frame,
} from "./contract";
import { text } from "./http";
import { Series } from "@status-page/core/maintenance";
type Client = Extract<Queryable, { release: unknown }>;
export function encodeFrame(f: Frame) {
  return `event: ${f.event}\ndata: ${JSON.stringify(f.data)}\n\n`;
}
type PageUpdate = {
  event: PageEvent;
  frames(pool: Queryable): Promise<Frame[]>;
};
export class Broadcaster {
  private pages = new Map<string, Set<(update: PageUpdate | null) => void>>();
  // Called on every event and resync, whichever page; the public page cache clears itself here.
  private any = new Set<() => void>();
  onAny(fn: () => void) {
    this.any.add(fn);
    return () => void this.any.delete(fn);
  }
  subscribe(page: string, fn: (update: PageUpdate | null) => void) {
    page = page.toLowerCase();
    let set = this.pages.get(page);
    if (!set) {
      set = new Set();
      this.pages.set(page, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) this.pages.delete(page);
    };
  }
  publish(event: PageEvent) {
    for (const fn of this.any) fn();
    const subscribers = this.pages.get(event.page_id.toLowerCase());
    if (!subscribers?.size) return;

    // Subscribers share the same render for this publication. It starts only
    // when a stream can consume it, so backpressure can still skip queued work.
    let rendered: Promise<Frame[]> | undefined;
    const update: PageUpdate = {
      event,
      frames: (pool) => (rendered ??= frames_for(pool, event)),
    };
    for (const fn of subscribers) fn(update);
  }
  resync() {
    for (const fn of this.any) fn();
    for (const set of this.pages.values()) for (const fn of set) fn(null);
  }
  get size() {
    return this.pages.size;
  }
}
export function boundary_crossed(series: Series, after: Date, upto: Date) {
  if (upto <= after) return false;
  const crossed = (n: number) => after.getTime() < n && n <= upto.getTime();
  return series
    .occurrences(
      new Date(after.getTime() - series.duration),
      new Date(upto.getTime() + 7 * 86400000 + 1000),
    )
    .some(
      (o) =>
        crossed(o.start.getTime()) ||
        crossed(o.end.getTime()) ||
        crossed(o.start.getTime() - 7 * 86400000),
    );
}
export async function tick(
  pool: Queryable,
  broadcaster: Broadcaster,
  after: Date,
  upto: Date,
) {
  const rows = (
    await pool.query(
      `SELECT m.id,m.page_id,p.slug,m.rrule,m.scheduled_start,m.scheduled_end FROM maintenances m JOIN pages p ON p.id=m.page_id WHERE m.rrule IS NOT NULL AND m.status='scheduled' AND NOT m.public_hidden ORDER BY m.page_id,m.id`,
    )
  ).rows;
  const sent = new Set<string>();
  for (const r of rows) {
    if (sent.has(r.page_id)) continue;
    try {
      if (
        boundary_crossed(
          Series.from_stored(r.rrule, r.scheduled_start, r.scheduled_end),
          after,
          upto,
        )
      ) {
        broadcaster.publish({ ...r, kind: "maintenance", op: "tick" });
        sent.add(r.page_id);
      }
    } catch {
      /* Invalid stored schedule is not guessed. */
    }
  }
  return [...sent];
}
export class Realtime {
  broadcaster = new Broadcaster();
  private client: Client | undefined;
  private reconnect: ReturnType<typeof setTimeout> | undefined;
  private clock: ReturnType<typeof setInterval> | undefined;
  private stopped = false;
  private started = false;
  private after = new Date();
  private ticking = false;
  constructor(private pool: ReturnType<typeof database>) {}
  async start() {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    await this.listen();
    this.clock = setInterval(async () => {
      if (this.ticking) return;
      this.ticking = true;
      const upto = new Date();
      try {
        await tick(this.pool, this.broadcaster, this.after, upto);
        this.after = upto;
      } catch {
        /* Keep the gap to retry. */
      } finally {
        this.ticking = false;
      }
    }, 15000);
    this.clock.unref();
  }
  private async listen() {
    if (this.stopped) return;
    let c: Client | undefined;
    const failed = () => {
      if (this.client !== c) return;
      this.client = undefined;
      c?.removeAllListeners("notification");
      c?.release(true);
      this.broadcaster.resync();
      if (!this.stopped) {
        clearTimeout(this.reconnect);
        this.reconnect = setTimeout(() => void this.listen(), 2000);
        this.reconnect.unref();
      }
    };
    try {
      c = await this.pool.connect();
      if (this.stopped) {
        c.release();
        return;
      }
      this.client = c;
      c.on("error", failed);
      c.on("end", failed);
      c.on("notification", (n) => {
        if (n.channel !== "page_events" || !n.payload) return;
        try {
          const e = JSON.parse(n.payload);
          if (
            ["page_id", "kind", "id", "slug", "op"].every(
              (k) => typeof e[k] === "string",
            )
          )
            this.broadcaster.publish(e);
        } catch {
          /* Malformed producer input cannot kill the listener. */
        }
      });
      await c.query("LISTEN page_events");
      this.broadcaster.resync();
    } catch {
      if (c && this.client === c) failed();
      else if (!this.stopped) {
        clearTimeout(this.reconnect);
        this.reconnect = setTimeout(() => void this.listen(), 2000);
        this.reconnect.unref();
      }
    }
  }
  async stop() {
    this.stopped = true;
    if (this.clock) clearInterval(this.clock);
    if (this.reconnect) clearTimeout(this.reconnect);
    const c = this.client;
    this.client = undefined;
    if (c) {
      await c.query("UNLISTEN page_events").catch(() => {
        /* Connection is being destroyed on stop. */
      });
      c.release(true);
    }
    this.started = false;
  }
}
let realtime: Realtime | undefined;
export const getRealtime = () => (realtime ??= new Realtime(database()));
export async function closeRealtime() {
  await realtime?.stop();
  realtime = undefined;
}
export async function sse(
  pool: Queryable,
  slug: string,
  request: Request,
  rt = getRealtime(),
): Promise<Response> {
  const page = await page_by_slug(pool, slug);
  if (!page) return text("page not found", 404);
  await rt.start();
  let cleanup = () => {};
  const encoder = new TextEncoder();
  let pending: (PageUpdate | null)[] = [],
    unsubscribe = () => {},
    timer: ReturnType<typeof setInterval>,
    closed = false,
    pumping = false,
    controller: ReadableStreamDefaultController<Uint8Array>;
  async function pump() {
    if (pumping || closed) return;
    pumping = true;
    try {
      while (
        pending.length &&
        !closed &&
        controller.desiredSize !== null &&
        controller.desiredSize > 0
      ) {
        const update = pending.shift()!,
          frames = update ? await update.frames(pool) : [resync()];
        if (closed) return;
        for (const f of frames)
          controller.enqueue(encoder.encode(encodeFrame(f)));
      }
    } catch {
      // Close the stream on render or enqueue failure so EventSource reconnects
      // cleanly instead of leaking an unhandled rejection from void pump().
      cleanup();
      try {
        controller.close();
      } catch {
        /* Already closed or errored. */
      }
    } finally {
      pumping = false;
    }
  }
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          unsubscribe();
          request.signal.removeEventListener("abort", abort);
          pending = [];
        };
        const abort = () => {
          cleanup();
          try {
            c.close();
          } catch {
            /* Already cancelled. */
          }
        };
        unsubscribe = rt.broadcaster.subscribe(page![0], (e) => {
          if (pending.length >= 64) pending = [null];
          else pending.push(e);
          void pump();
        });
        timer = setInterval(() => {
          if (closed || (c.desiredSize ?? 0) <= 0) return;
          try {
            c.enqueue(encoder.encode(":\n\n"));
          } catch {
            cleanup();
          }
        }, 15000);
        timer.unref();
        // The page may have been deleted between the lookup and subscribing,
        // and that event is gone: send a resync so the client reloads.
        void Promise.resolve()
          .then(() => pool.query("SELECT 1 FROM pages WHERE id=$1", [page![0]]))
          .then((r) => {
            if (r.rows.length) return;
            pending.push(null);
            void pump();
          })
          .catch(() => {
            /* Stream remains open if the post-subscribe check fails. */
          });
        request.signal.addEventListener("abort", abort, { once: true });
        if (request.signal.aborted) abort();
      },
      pull() {
        return pump();
      },
      cancel() {
        cleanup();
      },
    },
    { highWaterMark: 32 },
  );
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
