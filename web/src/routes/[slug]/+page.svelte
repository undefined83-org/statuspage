<script lang="ts">
  import Classic from '$lib/components/Classic.svelte';
  import type { PublicMetric } from '$lib/public-metric';
  import { untrack } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import type { PageView } from '$lib/contract/contract';
  import { applyFrame } from '$lib/apply-frame';
  import { subscribe } from '$lib/stream';
  import type { Shell as ShellData } from '$lib/shell';

  let { data }: { data: { charts: PublicMetric[]; view: PageView; shell: ShellData } } = $props();

  /**
   * THE SERVER LOAD IS THE BASE; live frames are an overlay on top of it.
   *
   * Seeding a `$state` from `data.view` instead would capture only the initial
   * value, so every re-render after a resync would depend on an effect running
   * to catch it up — the view would briefly show pre-reload data, and the
   * compiler says so (`state_referenced_locally`). With an overlay there is
   * nothing to catch up: `null` means "no live frame has landed", and the
   * server's view is used directly.
   */
  let overlay = $state<PageView | null>(null);

  /**
   * Whether the live stream has dropped. Starts `false`: the server-rendered
   * page is complete and correct as of its load, so the default is not to warn.
   * Flipped by the EventSource's own `error`/`open` events (status-page#20 —
   * the Tera page had this through /static/live-state.js; the port lost it).
   */
  let disconnected = $state(false);
  const view = $derived(overlay ?? data.view);

  // A fresh server load supersedes every frame that preceded it. Without this
  // the overlay would outlive the data it was computed from and quietly win
  // over newer server truth for the rest of the page's life.
  $effect(() => {
    void data.view;
    overlay = null;
  });

  /**
   * The subscription's target set, taken from `data.view` — THE SERVER'S VIEW,
   * never the live one.
   *
   * If this read `view`, a component frame would recompute it on every update.
   * The string would usually be identical so nothing would happen, and the one
   * time it differed the page would tear down its own stream mid-update. The
   * target set legitimately changes only when the server load produces
   * different groups, so that is what it depends on.
   */
  const targets = $derived({
    groupKeys: data.view.groups.map((g) => g.key),
    componentIds: data.view.groups.flatMap((g) => g.components.map((c) => c.id)),
  });

  $effect(() => {
    // Reconnects only when the rendered target set changes, mirroring htmx:
    // its `sse-swap` bindings came back with each swapped fragment, so a group
    // that appeared after a resync was subscribed. Binding once and never
    // rebinding would leave a post-resync group permanently deaf.
    const source = new EventSource(`/sse/page/${encodeURIComponent(data.view.page.slug)}`);
    return subscribe(source, targets, {
      onConnection: (connected) => {
        disconnected = !connected;
      },
      onFrame: (frame) => {
        if (frame.kind === 'resync') {
          // A NAVIGATION, NOT A MERGE. `resync` carries no data; the server
          // load is the only thing that can produce a whole view.
          void invalidateAll();
          return;
        }
        // `untrack` IS LOAD-BEARING, not decoration. This callback reads
        // `view`, and if that read were collected as a dependency of the
        // enclosing effect, every frame would tear the effect down and
        // reopen the EventSource. The page would still look correct on the
        // first transition and drop the second — the precise failure the
        // two-transition criterion exists to catch, disguised as a reconnect.
        overlay = untrack(() => applyFrame(view, frame));
      },
      onUnsupportedVersion: (v) => {
        console.warn(`[status-page] ignoring frame with unsupported contract version ${String(v)}`);
      },
      onParseError: (error) => {
        console.warn('[status-page] ignoring unparseable frame', error);
      },
    });
  });

</script>

<svelte:head>
  <title>Status — {view.page.company_name}</title>
</svelte:head>

<Classic {view} {disconnected} shell={data.shell} charts={data.charts}/>
