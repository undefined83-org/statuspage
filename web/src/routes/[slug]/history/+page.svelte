<script lang="ts">
  import type { PageData } from './$types';
  import Shell from '$lib/components/Shell.svelte';
  import HistoryEntry from '$lib/components/HistoryEntry.svelte';
  let { data }: { data: PageData } = $props();
  function page_href(page: number) {
    const query = new URLSearchParams({ page: String(page) });
    if (data.component) query.set('component', data.component);
    return `${data.shell.base}/history?${query}`;
  }
</script>

<svelte:head><title>Incident history — {data.shell.name}</title></svelte:head>

{#snippet pager(position: string)}
  <nav class="ha-pager" aria-label="History pages ({position})">
    {#if data.page < data.pages}
      <a class="ds-btn ds-btn--secondary ha-pg" href={page_href(data.page + 1)} aria-label="Older months">‹<span class="ha-pg-word">Older</span></a>
    {:else}
      <button class="ds-btn ds-btn--secondary ha-pg" disabled aria-label="Older months">‹<span class="ha-pg-word">Older</span></button>
    {/if}
    <div class="ha-range"><span>{data.range}</span><span class="ha-pages">Page {data.page} of {data.pages}</span></div>
    {#if data.page > 1}
      <a class="ds-btn ds-btn--secondary ha-pg" href={page_href(data.page - 1)} aria-label="Newer months"><span class="ha-pg-word">Newer</span>›</a>
    {:else}
      <button class="ds-btn ds-btn--secondary ha-pg" disabled aria-label="Newer months"><span class="ha-pg-word">Newer</span>›</button>
    {/if}
  </nav>
{/snippet}

<Shell shell={data.shell} current="incidents">
  <section class="section ha-top">
    <a class="detail-back" href={data.shell.home}>← Current status</a>
    <div class="ha-head">
      <h1 class="detail-title">Incident history</h1>
      <form method="GET" action="{data.shell.base}/history" class="ha-filter">
        <input type="hidden" name="page" value={data.page} />
        <label class="ha-filter-label" for="history-component">Components</label>
        <select id="history-component" name="component" value={data.component} onchange={(event) => event.currentTarget.form?.requestSubmit()}>
          <option value="">All components</option>
          {#each data.components as component (component.id)}<option value={component.id}>{component.name}</option>{/each}
        </select>
        <noscript><button class="ds-btn ds-btn--secondary" type="submit">Apply filter</button></noscript>
      </form>
    </div>
    {@render pager('top')}
    {#key `${data.page}:${data.component}`}
      {#each data.months as month (month.key)}
        <div class="history-month">
          <div class="section-head">
            <h2 class="section-title">{month.label}</h2>
            {#if month.count}<span class="ha-count">{month.count}</span>{/if}
          </div>
          <div class="ds-card past-list">
            {#each month.entries.slice(0, 3) as entry (entry.key)}<HistoryEntry {entry} base={data.shell.base} />
            {:else}<p class="past-empty">No incidents reported for this month.</p>{/each}
            {#if month.entries.length > 3}
              <details class="ha-month-more">
                <summary class="ha-showall"><span class="ha-closed">+ Show all {month.entries.length} entries</span><span class="ha-open">− Collapse {month.short}</span></summary>
                <div class="ha-more-entries">
                  {#each month.entries.slice(3) as entry (entry.key)}<HistoryEntry {entry} base={data.shell.base} />{/each}
                </div>
              </details>
            {/if}
          </div>
        </div>
      {/each}
    {/key}
    {@render pager('bottom')}
    {#if data.page === data.pages && data.starts}<p class="ha-start">History starts {data.starts}.</p>{/if}
  </section>
</Shell>

<style>
  .ha-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .ha-head .detail-title { margin-bottom: 0; }
  .ha-filter { display: flex; flex-direction: column; gap: 4px; max-width: 100%; }
  .ha-filter-label { font-size: 11px; font-weight: 600; color: var(--color-text-subtle); text-transform: uppercase; letter-spacing: .05em; }
  .ha-filter select { font-size: 13px; font-weight: 500; font-family: inherit; color: var(--color-text); background: var(--color-surface); border: 1px solid var(--color-border); border-radius: 8px; padding: 8px 10px; min-width: 170px; max-width: 100%; }
  .ha-pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 22px; }
  .ha-pg { font-size: 13px; padding: 9px 13px; min-width: 44px; min-height: 38px; text-decoration: none; }
  .ha-pg:disabled { opacity: .35; cursor: default; }
  .ha-range { display: flex; flex-direction: column; align-items: center; gap: 2px; font-size: 14px; font-weight: 650; text-align: center; }
  .ha-pages { font-size: 11.5px; font-weight: 500; color: var(--color-text-subtle); }
  .ha-count { font-size: 12px; color: var(--color-text-subtle); font-weight: 500; white-space: nowrap; }
  .ha-showall { box-sizing: border-box; width: 100%; background: none; border: none; border-top: 1px solid var(--color-hairline); padding: 12px 18px; text-align: left; color: var(--color-accent); font-size: 13px; font-weight: 600; cursor: pointer; list-style: none; }
  .ha-showall::-webkit-details-marker { display: none; }
  .ha-showall:hover { text-decoration: underline; }
  .ha-open, .ha-month-more[open] .ha-closed { display: none; }
  .ha-month-more[open] .ha-open { display: inline; }
  .ha-month-more[open] { position: relative; padding-bottom: 42px; }
  .ha-month-more[open] .ha-showall { position: absolute; bottom: 0; left: 0; }
  .ha-more-entries { border-top: 1px solid var(--color-hairline); }
  .ha-start { margin: 18px 0 0; text-align: center; font-size: 12.5px; color: var(--color-text-subtle); }
  @media (max-width: 719px) {
    .ha-filter, .ha-filter select { width: 100%; }
    .ha-pg-word { display: none; }
  }
</style>
