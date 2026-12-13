<script lang="ts">
  import type { HistoryEntry } from '$lib/server/history';
  import Icon from './Icon.svelte';
  import IncidentUpdates from './IncidentUpdates.svelte';
  import LinkedText from './LinkedText.svelte';
  let { entry, base }: { entry: HistoryEntry; base: string } = $props();
</script>

<article class="ha-entry" id="e-{entry.key}" style="--inc: {entry.color}">
  <div class="ha-title-row">
    {#if entry.kind === 'maintenance'}
      <span class="ha-wrench"><Icon name="wrench" size={15} stroke="var(--color-info)" /></span>
    {/if}
    <a class="ha-title" style="color: {entry.color}" href="{base}/{entry.kind === 'maintenance' ? 'maintenances' : 'incidents'}/{entry.id}">{entry.title}</a>
    {#if entry.kind === 'maintenance'}<span class="maint-status" data-status="completed">Maintenance</span>{/if}
  </div>
  <p class="ha-last"><strong>{entry.latest.state}</strong>{#if entry.latest.body}{" — "}<LinkedText text={entry.latest.body} />{/if}</p>
  <div class="ha-when">{entry.meta}</div>
  {#if entry.updates.length > 1}
    <details class="ha-disclosure">
      <summary class="ha-toggle">
        <span class="ha-closed">Show all {entry.updates.length} updates</span><span class="ha-open">Hide updates</span>
        <span class="ha-chev"><Icon name="chevron" size={14} /></span>
      </summary>
      <div class="incident-updates ha-updates"><IncidentUpdates updates={entry.updates} /></div>
    </details>
  {/if}
</article>

<style>
  .ha-entry { padding: 15px 18px; border-bottom: 1px solid var(--color-hairline); }
  .ha-entry:last-of-type { border-bottom: none; }
  .ha-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .ha-wrench { display: grid; place-items: center; }
  .ha-title { font-size: 15px; font-weight: 650; text-decoration: none; overflow-wrap: anywhere; }
  .ha-title:hover { text-decoration: underline; }
  .ha-last { margin: 6px 0 0; font-size: 13.5px; line-height: 1.5; color: var(--color-text-muted); overflow-wrap: anywhere; }
  .ha-last strong { color: var(--color-text); font-weight: 650; }
  .ha-when { margin-top: 4px; font-size: 12px; color: var(--color-text-subtle); font-weight: 500; overflow-wrap: anywhere; }
  .ha-toggle { margin-top: 8px; background: none; border: none; padding: 4px 0; color: var(--color-accent); font-size: 12.5px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; list-style: none; }
  .ha-toggle::-webkit-details-marker { display: none; }
  .ha-toggle:hover { text-decoration: underline; }
  .ha-chev { display: grid; place-items: center; transition: transform .18s; }
  details[open] .ha-chev { transform: rotate(180deg); }
  .ha-open, details[open] .ha-closed { display: none; }
  details[open] .ha-open { display: inline; }
  .ha-updates { margin-top: 12px; margin-left: 5px; overflow-wrap: anywhere; }
  @media (max-width: 719px) { .ha-entry { padding: 14px; } }
</style>
