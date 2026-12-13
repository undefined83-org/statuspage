<script lang="ts">
  import type { ActiveIncidentView } from '$lib/contract/contract';
  import SubscriptionForm from './SubscriptionForm.svelte';
  import type {SubscriptionContext} from '$lib/subscriptions';
  import Icon from './Icon.svelte';
  import IncidentUpdates from './IncidentUpdates.svelte';
  let { active, base,slug='',context }: { active: ActiveIncidentView[]; base: string;slug?:string;context?:SubscriptionContext } = $props();
</script>

<!--
  THE WHOLE BLOCK RENDERS OR NOTHING DOES: no empty heading without incidents.

  The status view shows only the LATEST update of each active incident (the
  server sends them newest first). The full chronology stays on the incident
  page, one click away, so nothing is erased from the record (status-page#29,
  SRE note 68567).

  The `incidents` SSE frame carries the full list, not a delta, because a
  brand-new incident has no pre-existing node to swap.
-->
{#if active.length > 0}
  <section class="section">
    <div class="section-head">
      <Icon name="activity" size={18} />
      <h2 class="section-title">Active Incidents</h2>
    </div>
    {#each active as inc (inc.id)}
      <div class="ds-card incident" id="incident-{inc.id}" style="--inc: {inc.impact_color}">
        <div class="incident-bar"></div>
        <div class="incident-main">
          <div class="incident-head">
            <span class="incident-impact" style="color: {inc.impact_color}">
              <Icon name="alert" size={15} stroke={inc.impact_color} />{inc.impact_label}
            </span>
            {#if inc.affects}<span class="incident-affects">Affects: {inc.affects}</span>{/if}
          </div>
          <h3 class="incident-title">{inc.title}</h3>
          {#if inc.updates.length > 0}
            <div class="incident-updates"><IncidentUpdates updates={inc.updates.slice(0, 1)} /></div>
          {/if}
          {#if context}
            {@const incident=context.incidents.find(i=>i.id===inc.id)??{id:inc.id,title:inc.title,component_ids:[]}}
            {#if incident}<details class="sub-follow"><summary class="ds-btn ds-btn--secondary"><Icon name="bell" size={14}/>Follow</summary><SubscriptionForm {slug} {context} {incident} mode="incident" initialType="incident"/></details>{/if}
          {/if}
          <a class="incident-more" href="{base}/incidents/{inc.id}">
            {inc.updates.length > 1 ? `All ${inc.updates.length} updates →` : 'Incident details →'}
          </a>
        </div>
      </div>
    {/each}
  </section>
{/if}
