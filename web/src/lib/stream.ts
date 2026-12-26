import { CONTRACT_VERSION, type FrameData } from './contract/contract';

/**
 * The live-update subscription for `GET /sse/page/{slug}`.
 *
 * Replaces htmx's `sse-swap` per-element wiring. Event NAMES are unchanged —
 * `overall`, `incidents`, `maintenances`, `component-<uuid>`, `group-<uuid>`,
 * `resync` — only the payloads became JSON.
 *
 * ## Why this takes an explicit target list
 *
 * htmx subscribed by putting `sse-swap` on elements, so an event with no
 * matching element was silently dropped. `group-ungrouped` is exactly that: the
 * server emits it for an ungrouped component and the document declares no such
 * target, so today it reaches nobody.
 *
 * A client that naively handled every `group-*` event would make that dead event
 * live and start rendering a group header the current page never shows — a
 * behaviour change wearing a faithful port's clothes. So subscription is
 * explicit: we listen for the keys the page actually rendered, and
 * `group-ungrouped` stays a no-op unless it is one of them. status-page#21 names
 * this directly.
 */
export interface StreamTargets {
  /** `group-<uuid>` keys present in the rendered page. */
  groupKeys: readonly string[];
  /** Component ids present in the rendered page. */
  componentIds: readonly string[];
}

export interface StreamHandlers {
  onFrame: (frame: FrameData) => void;
  /**
   * The stream's connection state: `false` when it errors or drops, `true`
   * when it (re)opens. status-page#20: a page whose live updates have died
   * must be able to SAY so instead of looking live while frozen. EventSource
   * retries on its own; recovery clears the warning, because a warning that
   * outlives the fault makes a live page look stale.
   */
  onConnection?: (connected: boolean) => void;
  /** A payload whose version we do not understand. Never rendered. */
  onUnsupportedVersion?: (v: unknown) => void;
  onParseError?: (error: unknown) => void;
}

/** The minimum of `EventSource` this needs, so tests can supply a fake. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  close(): void;
}

/**
 * Wire the stream. Returns a teardown.
 *
 * ONE LISTENER PER EVENT NAME, BOUND ONCE. The failure this shape prevents is
 * the one QA made an acceptance criterion: a subscription that delivers the
 * FIRST update and then goes deaf. Under htmx that happened when an
 * `outerHTML` swap replaced an element without its `sse-swap` attribute; here
 * the equivalent is binding listeners inside a render, or replacing the source
 * on each update, so the second event lands on a dead handler.
 *
 * A test that fires ONE transition cannot tell the two apart. Two consecutive
 * transitions on the same target can.
 */
export function subscribe(
  source: EventSourceLike,
  targets: StreamTargets,
  handlers: StreamHandlers,
): () => void {
  const names = [
    'overall',
    'incidents',
    'maintenances',
    'resync',
    ...targets.groupKeys,
    ...targets.componentIds.map((id) => `component-${id}`),
  ];

  // `open` and `error` are the transport's own events, not server frames: they
  // carry no data and are never parsed.
  source.addEventListener('open', () => handlers.onConnection?.(true));
  source.addEventListener('error', () => handlers.onConnection?.(false));

  for (const name of names) {
    source.addEventListener(name, (event) => {
      let frame: FrameData;
      try {
        frame = JSON.parse(event.data) as FrameData;
      } catch (error) {
        handlers.onParseError?.(error);
        return;
      }

      // REFUSE, DO NOT BEST-EFFORT. Applying a payload whose shape we do not
      // know drops whichever fields moved and shows up as a blank region rather
      // than as a contract break.
      if (frame.v !== CONTRACT_VERSION) {
        handlers.onUnsupportedVersion?.((frame as { v: unknown }).v);
        return;
      }

      handlers.onFrame(frame);
    });
  }

  return () => source.close();
}
