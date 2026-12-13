<script lang="ts">
  import type { PageView } from '$lib/contract/contract';
  import type { Shell } from '$lib/shell';
  import type { PublicMetric } from '$lib/public-metric';
  import { historyDays } from '$lib/classic';
  import { freshnessSentence } from '$lib/freshness';
  import m from '../../../messages/classic.json';
  import ActiveIncidents from './ActiveIncidents.svelte';
  import ScheduledMaintenance from './ScheduledMaintenance.svelte';
  import PastIncidents from './PastIncidents.svelte';
  import UptimeBar from './UptimeBar.svelte';
  import Charts from './Charts.svelte';

  let { view, shell, charts, disconnected }: {
    view: PageView; shell: Shell; charts: PublicMetric[]; disconnected: boolean;
  } = $props();
  const percentage = new Intl.NumberFormat('en', { minimumFractionDigits: 1, maximumFractionDigits: 2 });
  let menu: HTMLDetailsElement;
  function close(event: Event) {
    if (menu.open && !event.composedPath().includes(menu)) menu.open = false;
  }
  function key(event: KeyboardEvent) {
    if (menu.open && event.key === 'Escape') {
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
  }
</script>

<svelte:window onclick={close} onfocusin={close} onkeydown={key}/>
<svelte:head>
  <link rel="alternate" type="application/rss+xml" href={shell.base + '/history.rss'}/>
  <link rel="alternate" type="application/atom+xml" href={shell.base + '/history.atom'}/>
</svelte:head>
<a class="skip-link" href="#classic-main">{m.skip}</a>
<div class="classic">
  <header>
    <div class="inner">
      <a class="word" href={shell.base || "/versions/classic"}>
        <svg width="35" height="36" viewBox="0 0 36 36" aria-hidden="true">
          <path d="M3 12Q18 0 33 12" stroke="currentColor" stroke-width="6" fill="none"/>
          <circle cx="18" cy="22" r="9" fill="currentColor"/>
        </svg>
        {m.brand}
      </a>
      {#if import.meta.env.MODE !== "classic"}<a class="report" href="mailto:hello@undefined83.com">{m.report}</a>{/if}
      <details bind:this={menu}>
        <summary class="ds-btn">{m.subscribe}</summary>
        <div class="options ds-card">
          {#if shell.subscribe}<a href={shell.base + '/subscribe'}>{m.email}</a>{/if}
          <p>{m.hint}</p>
          <a href={shell.base + '/history.rss'} data-sveltekit-reload>{m.rss}</a>
          <a href={shell.base + '/history.atom'} data-sveltekit-reload>{m.atom}</a>
        </div>
      </details>
    </div>
  </header>
  <main id="classic-main" class="inner">
    {#if disconnected}<p role="alert">{m.offline}</p>{/if}
    <h1 class="health" aria-live="polite" data-state={view.overall.status}
      style:background-color={view.overall.status === 'operational' ? undefined : view.overall.color}>{view.overall.title}</h1>
    {#if view.freshness.state !== 'current'}<p>{freshnessSentence(view.freshness)}</p>{/if}
    <ActiveIncidents active={view.active} base={shell.base} slug={shell.slug} context={shell.subscriptions}/>
    <ScheduledMaintenance scheduled={view.scheduled}/>
    <div class="period">{m.window} <a href={shell.base + '/uptime'}>{m.uptime}</a></div>
    {#each view.groups as group (group.key)}
      {@const days = historyDays(group)}
      <details class="cluster">
        <summary>
          <span class="label"><b>{group.name}</b>
            <span class="state" style:color={group.status_color}>{group.status_label}</span>
          </span>
          {#if days.length}
            <span class="bars">
              {#each days as day}
                <span class="bar" data-status={day.status} title={day.date + ' · ' + m[day.status]}></span>
              {/each}
            </span>
            <span class="dates">
              {m.ago}<i></i>
              {#if group.components.length === 1 && group.components[0].uptime}
                {percentage.format(Number(group.components[0].uptime.pct))} {m.percent}
              {:else}
                {days.filter(d => d.status !== 'unknown').length} {m.coverage}
              {/if}
              <i></i>{m.today}
            </span>
          {/if}
        </summary>
        {#each group.components as component (component.id)}
          <div class="component">
            <div class="label">{component.name}<span style:color={component.status_color}>{component.status_label}</span></div>
            {#if component.days.length}<UptimeBar {component}/>{/if}
          </div>
        {/each}
      </details>
    {/each}
    <Charts {charts}/>
    <PastIncidents past={view.past} base={shell.base}/>
    <footer>{shell.name} · <a href={import.meta.env.MODE === "classic" ? shell.home + "?view=custom" : shell.home}>{m.custom}</a></footer>
  </main>
</div>

<style>
  .classic {
    --color-accent: #0052cc;
    --color-surface: #fbfbfb;
    --color-text: #172b4d;
    --color-success: #36b37e;
    --color-warning: #ffab00;
    background:var(--color-surface); color:var(--color-text); min-height:100vh;
    font: 400 16px/1.5 var(--font-sans);
  }
  .inner { width:min(850px, 92%); margin:auto; }
  a { text-decoration:none; color:var(--color-accent); }
  a:hover { text-decoration:underline; }
  header { background:var(--color-accent); color:var(--color-accent-contrast); }
  header .inner, .word, .label, .dates { display:flex; align-items:center; }
  header .inner { min-height:88px; gap:var(--space-xl); }
  .word { font-size:36px; letter-spacing:0; margin-right:auto; gap:var(--space-sm); color:inherit; }
  .report { font-size:14px; color:inherit; }
  details { position:relative; }
  summary { cursor:pointer; list-style:none; }
  summary::-webkit-details-marker { display:none; }
  summary.ds-btn { min-height:40px; background:var(--color-warning); color:var(--color-text); font-size:14px; }
  .options { position:absolute; right:0; top:calc(100% + 6px); padding:var(--space-lg); width:240px; z-index:4; color:var(--color-text); }
  .options a { display:block; line-height:44px; }
  main { padding:70px 0; }
  .health { color:var(--color-accent-contrast); background:var(--color-success); padding:18px 20px; font-size:20px;
    margin:0; border-radius:var(--radius-sm); }
  .period { margin-top:94px; text-align:right; color:var(--color-text-muted); font-size:14px; }
  .cluster { border:1px solid var(--color-border); }
  .cluster + .cluster { border-top:0; }
  .cluster summary,.component { padding:21px 20px; }
  .component { border-top:1px solid var(--color-border); padding-left:40px; }
  .label { justify-content:space-between; gap:var(--space-sm); overflow-wrap:anywhere; }
  .label b:before { content:'⊞'; margin-right:var(--space-sm); color:var(--color-text-muted); font-weight:400; }
  .cluster[open] .label b:before { content:'⊟'; }
  .label span { font-size:14px; text-align:right; }
  .bars { display:flex; height:34px; gap:clamp(1px,.32vw,4px); margin:var(--space-xs) 0; }
  .bar { flex:1; background:var(--color-success); }
  .bar[data-status="unknown"] { background:var(--color-border); }
  .bar[data-status="degraded"] { background:var(--color-warning); }
  .bar[data-status="partial_outage"] { background:var(--color-warning); }
  .bar[data-status="major_outage"] { background:var(--color-danger); }
  .dates { color:var(--color-text-muted); font-size:14px; gap:var(--space-lg); }
  i { flex:1; border-top:3px solid var(--color-border); }
  footer { padding:var(--space-2xl) 0; }
  @media(max-width:650px) {
    .word { font-size:22px; gap:var(--space-xs); }
    .word svg { width:24px; }
    .report { display:none; }
    header .inner { gap:var(--space-xs); min-height:72px; }
    summary.ds-btn { font-size:12px; padding:var(--space-sm); }
    .cluster summary,.component { padding:var(--space-lg) var(--space-md); }
    main { padding:var(--space-2xl) 0; }
    .period { margin:var(--space-2xl) 0 var(--space-xs); font-size:12px; }
    .dates { gap:var(--space-xs); font-size:12px; }
  }
</style>
