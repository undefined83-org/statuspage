<script lang="ts">
  import type { PastIncidentView } from '$lib/contract/contract';
  import Icon from './Icon.svelte';
  import IncidentUpdates from './IncidentUpdates.svelte';
  let { past, base, limit = 5 }: { past: PastIncidentView[]; base: string; limit?: number } = $props();
  const shown = $derived(past.slice(0, limit));
</script>

<!--
  The design's Past Incidents card: expandable rows (dot, title, "duration ·
  date", chevron), then "Incident history →". `open` is server-decided and the
  server always says closed; opening is the visitor's click. <details> keeps
  that working without JavaScript.
-->
<section class="section" id="incidents">
  <div class="section-head">
    <Icon name="history" size={18} />
    <h2 class="section-title">Past Incidents</h2>
  </div>
  <div class="ds-card past-list">
    {#each shown as inc (inc.id)}
      <details class="past-inc" open={inc.open}>
        <summary class="past-inc-head">
          <span class="past-inc-dot" style="background: {inc.dot_color}"></span>
          <span class="past-inc-title">{inc.title}</span>
          <span class="past-inc-meta">{inc.meta}</span>
          <span class="past-inc-chevron"><Icon name="chevron" size={15} /></span>
        </summary>
        <div class="past-inc-body">
          <IncidentUpdates updates={inc.updates} />
          <a class="past-inc-link" href="{base}/incidents/{inc.id}">Incident details →</a>
        </div>
      </details>
    {:else}
      <div class="past-empty">No incidents reported.</div>
    {/each}
  </div>
  <a class="history-link" href="{base}/history">Incident history →</a>
</section>
