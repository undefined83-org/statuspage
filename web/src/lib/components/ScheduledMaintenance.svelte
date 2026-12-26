<script lang="ts">
  import type { MaintenanceView } from '$lib/contract/contract';
  import Icon from './Icon.svelte';
  import LinkedText from './LinkedText.svelte';
  let { scheduled }: { scheduled: MaintenanceView[] } = $props();
</script>

<!--
  The design's Scheduled Maintenance card. `data-status` is the SERVER'S status,
  never one derived here from `when`: for a recurring series it is the rule
  applied by the server's clock (status-page#25).

  Keyed by `key`, not `id`: one series can list two entries (the occurrence in
  progress and the next one).
-->
{#if scheduled.length > 0}
  <section class="section" aria-labelledby="maintenance-title">
    <div class="section-head">
      <Icon name="calendar" size={18} />
      <h2 class="section-title" id="maintenance-title">Scheduled Maintenance</h2>
    </div>
    {#each scheduled as m (m.key)}
      <article class="ds-card scheduled" id="maintenance-{m.key}" data-recurring={m.recurrence === null ? 'no' : 'yes'}>
        <div class="scheduled-icon"><Icon name="wrench" size={18} stroke="var(--color-info)" /></div>
        <div class="scheduled-main">
          <div class="scheduled-head">
            <span class="scheduled-title">{m.title}</span>
            <span class="maint-status" data-status={m.status}>{m.status_label}</span>
          </div>
          <div class="scheduled-when">
            {m.when}{#if m.components.length > 0} · Affects {m.components.join(', ')}{/if}
          </div>
          {#if m.recurrence !== null}<div class="scheduled-when scheduled-repeats">Repeats: {m.recurrence}</div>{/if}
          {#if m.body}<div class="scheduled-body"><LinkedText text={m.body} /></div>{/if}
        </div>
      </article>
    {/each}
  </section>
{/if}
