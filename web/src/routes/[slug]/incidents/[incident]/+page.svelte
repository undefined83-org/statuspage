<script lang="ts">
  import type { PageData } from './$types';
  import SubscriptionForm from '$lib/components/SubscriptionForm.svelte';
  import Shell from '$lib/components/Shell.svelte';
  import IncidentUpdates from '$lib/components/IncidentUpdates.svelte';
  import LinkedText from '$lib/components/LinkedText.svelte';
  let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>{data.incident.title} — {data.shell.name}</title><meta name="robots" content="noindex" /></svelte:head>

<Shell shell={data.shell} current="incidents">
  <section class="section">
    <a class="detail-back" href="{data.shell.base}/history">← Incident history</a>
    <h1 class="detail-title">{data.incident.title}</h1>
    <div class="detail-meta" data-status={data.incident.status}>
      <span class="past-inc-dot" style="background: {data.incident.color}; display: inline-block; margin-right: 6px"></span>{data.incident.meta}
    </div>
    {#if data.shell.subscriptions}
      {@const incident=data.shell.subscriptions.incidents.find(i=>i.id===data.incident.id)}
      {#if incident}<details class="ds-card sub-follow sub-follow-detail" open><summary class="ds-btn ds-btn--secondary">Follow this incident</summary><SubscriptionForm slug={data.shell.slug} context={data.shell.subscriptions} {incident} mode="incident" initialType="incident"/></details>{/if}
    {/if}
    {#if data.postmortem}
      <section class="ds-card detail-card postmortem" aria-labelledby="postmortem-title">
        <div class="iu-line"><h2 class="iu-state" id="postmortem-title">Postmortem</h2><span class="iu-time">{data.postmortem.published}</span></div>
        <div class="iu-body"><LinkedText text={data.postmortem.body} /></div>
      </section>
    {/if}
    <div class="ds-card detail-card" style="--inc: {data.incident.color}">
      <div class="incident-updates"><IncidentUpdates updates={data.updates} /></div>
    </div>
  </section>
</Shell>
