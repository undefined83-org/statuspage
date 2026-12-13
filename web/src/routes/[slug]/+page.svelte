<script lang="ts">
  import Classic from '$lib/components/Classic.svelte';
  import Charts from '$lib/components/Charts.svelte';
  import type { PublicMetric } from '$lib/public-metric';
  import { untrack } from 'svelte';
  import { invalidateAll } from '$app/navigation';
  import type { PageView } from '$lib/contract/contract';
  import { applyFrame } from '$lib/apply-frame';
  import { freshnessSentence } from '$lib/freshness';
  import { subscribe } from '$lib/stream';
  import type { Shell as ShellData } from '$lib/shell';
  import Shell from '$lib/components/Shell.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import SubscriptionForm from '$lib/components/SubscriptionForm.svelte';
  import UptimeBar from '$lib/components/UptimeBar.svelte';
  import ActiveIncidents from '$lib/components/ActiveIncidents.svelte';
  import ScheduledMaintenance from '$lib/components/ScheduledMaintenance.svelte';
  import PastIncidents from '$lib/components/PastIncidents.svelte';

  let { data }: { data: { classic?: boolean; charts: PublicMetric[]; view: PageView; shell: ShellData;watch?:{type:string;ids:string[]}|null } } = $props();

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
  let selection=$state<{type:string;ids:string[]}|null|undefined>(undefined);
  const watch=$derived(selection===undefined?data.watch:selection);
  const allIds=$derived(data.view.groups.flatMap(g=>g.components.map(c=>c.id)));
  function watchIds(ids:string[]){return `${data.shell.home}?watch=pick${ids.map(id=>`&component_ids=${id}`).join('')}#uptime`;}
  function toggleWatch(event:MouseEvent,ids:string[]){event.preventDefault();const picked=watch?.type==='page'?allIds:watch?.ids??[];selection={type:'components',ids:ids.every(id=>picked.includes(id))?picked.filter(id=>!ids.includes(id)):[...new Set([...picked,...ids])]};}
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
    const source = new EventSource(`/sse/page/${data.view.page.slug}`);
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

  const LEGEND = [
    ['Operational', 'var(--color-success)'],
    ['Degraded Performance', 'var(--color-warning)'],
    ['Partial Outage', 'var(--status-partial)'],
    ['Major Outage', 'var(--color-danger)'],
  ] as const;
  const gaps = $derived(view.groups.some((g) => g.components.some((c) => c.days.some((d) => d.status === 'unknown'))));

  /**
   * "Last updated N mins ago", as in the design, but only when the server's
   * freshness verdict says the data is current. A stale or incomplete page
   * keeps the server's own sentence: a friendly relative time must never make
   * stale data look live.
   */
  function ago(through: string): string | null {
    const at = Date.parse(through.replace(' UTC', 'Z').replace(' ', 'T'));
    if (!Number.isFinite(at)) return null;
    const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min${mins === 1 ? '' : 's'} ago`;
    const h = Math.floor(mins / 60);
    return h < 24 ? `${h} hour${h === 1 ? '' : 's'} ago` : `${Math.floor(h / 24)} day${h < 48 ? '' : 's'} ago`;
  }
  const updated = $derived(
    view.freshness.state === 'current' && view.freshness.data_current_through
      ? ago(view.freshness.data_current_through)
      : null,
  );
</script>

<svelte:head>
  <title>Status — {view.page.company_name}</title>
</svelte:head>

{#if data.classic}
  <Classic {view} {disconnected} shell={data.shell} charts={data.charts}/>
{:else}
<Shell shell={data.shell} current="current" subscribeLabel={watch?(watch.type==='page'?'Watching everything':'Choosing services'):'Subscribe'}>
  <!-- `hidden`, not a class: the warning must leave the accessibility tree too. -->
  <div class="live-state" id="live-state" role="status" aria-live="polite" hidden={!disconnected}>
    <strong>Live updates are disconnected.</strong>
    <span>What you see below was correct when the page loaded and may now be out of date. Reload to fetch the current status.</span>
  </div>

  <!--
    The overall banner comes FIRST, as in the approved design. `data-status`
    reads `overall.status`, NOT `overall.key`: `key` collapses degraded /
    partial / major into "incident" to pick the glyph.
  -->
  <div id="current-status">
    <div class="banner" data-status={view.overall.status} data-variant={view.overall.key} style:background={view.overall.color}>
      <div class="banner-icon">
        <Icon
          name={view.overall.key === 'operational' ? 'check_circle' : view.overall.key === 'maintenance' ? 'wrench' : 'alert'}
          size={30}
          stroke="#fff"
        />
      </div>
      <div class="banner-text">
        <div class="banner-title">{view.overall.title}</div>
        <div class="banner-sub freshness" data-freshness={view.freshness.state} title={freshnessSentence(view.freshness)}>
          {updated ? `Last updated ${updated}` : freshnessSentence(view.freshness)}
        </div>
      </div>
    </div>
  </div>

  <!--
    `#active-incidents` RENDERS UNCONDITIONALLY, empty or not: it is the live
    update target for the `incidents` event.
  -->
  <div id="active-incidents"><ActiveIncidents active={view.active} base={data.shell.base} slug={data.shell.slug} context={data.shell.subscriptions} /></div>
  <div id="scheduled-maintenances"><ScheduledMaintenance scheduled={view.scheduled} /></div>

  <Charts charts={data.charts} />

  <section class="section" id="uptime">
    <div class="section-head">
      <h2 class="section-title">{watch?'Tap a bell to watch a service':'Current Status by Service'}</h2>
      {#if data.shell.subscribe}<a class="ds-btn ds-btn--secondary sub-watch-all" href="{data.shell.home}?watch=all#uptime" onclick={e=>{e.preventDefault();selection={type:'page',ids:allIds};}}><Icon name="bell" size={15}/>Watch everything</a>{/if}
      <span class="section-legend" aria-hidden="true">
        {#each LEGEND as [label, color] (label)}
          <span class="legend-item"><span class="legend-dot" style="background: {color}"></span>{label}</span>
        {/each}
        {#if gaps}<span class="legend-item"><span class="legend-dot legend-nodata"></span>No data</span>{/if}
      </span>
    </div>
    <div class="components">
      {#each view.groups as group (group.key)}
        <!-- `data-status` on the <details> is the group's live update target. -->
        <details class="ds-card group" open data-status={group.status}>
          <summary class="ds-card__header group-head" id={group.key}>
            <span class="group-chevron"><Icon name="chevron" size={16} /></span>
            <span class="group-name">{group.name}</span>
            {#if data.shell.subscribe}<a class="sub-bell" href={watchIds(group.components.map(c=>c.id))} onclick={e=>{e.stopPropagation();toggleWatch(e,group.components.map(c=>c.id));}} aria-label="Watch {group.name}"><Icon name="bell" size={14}/>{watch && group.components.every(c=>watch.type==='page'||watch.ids.includes(c.id))?'Watching':'Watch'}</a>{/if}
            <span class="group-status" style="color: {group.status_color}"
              ><span class="pill-dot" style="background: {group.status_color}"></span>{group.status_label}</span
            >
          </summary>
          <div class="ds-card__body group-body">
            {#each group.components as component (component.id)}
              <div class="comp-row" class:sub-watching={watch?.type==='page'||watch?.ids.includes(component.id)} id="component-{component.id}" data-status={component.status}>
                <div class="comp-head">
                  <div class="comp-name-wrap">
                    <span class="comp-name">{component.name}</span>
                    {#if component.desc}<span class="comp-desc">{component.desc}</span>{/if}
                  </div>
                  <!-- `status_label` is the displayed string; the raw status lives in `data-status`. -->
                  {#if data.shell.subscribe}<a class="sub-bell" class:chosen={watch?.type==='page'||watch?.ids.includes(component.id)} href={watchIds([component.id])} onclick={e=>toggleWatch(e,[component.id])}><Icon name="bell" size={14}/>{watch?.type==='page'||watch?.ids.includes(component.id)?'Watching':'Watch'}</a>{/if}
                  <span class="pill ds-tag" style="color: {component.status_color}"
                    ><span class="pill-dot" style="background: {component.status_color}"></span>{component.status_label}</span
                  >
                </div>
                {#if component.days.length > 0}<UptimeBar {component} />{/if}
              </div>
            {/each}
          </div>
        </details>
      {/each}
    </div>
  </section>

  {#if watch && data.shell.subscriptions}
    <div class="sub-watch-panel"><SubscriptionForm slug={data.shell.slug} context={data.shell.subscriptions} mode="watch" initialType="components" initialIds={watch.type==='page'?allIds:watch.ids}/><a class="sub-watch-cancel" href={data.shell.home} onclick={e=>{e.preventDefault();selection=null;}}>Cancel</a></div>
  {/if}
  <PastIncidents past={view.past} base={data.shell.base} />
</Shell>

{/if}
