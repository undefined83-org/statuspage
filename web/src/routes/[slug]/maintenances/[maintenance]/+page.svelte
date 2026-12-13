<script lang="ts">
  import type { PageData } from './$types';
  import Shell from '$lib/components/Shell.svelte';
  import LinkedText from '$lib/components/LinkedText.svelte';
  let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>{data.maintenance.title} — {data.shell.name}</title><meta name="robots" content="noindex" /></svelte:head>

<Shell shell={data.shell} current="none">
  <section class="section">
    <a class="detail-back" href={data.shell.home}>← Current status</a>
    <h1 class="detail-title">{data.maintenance.title}</h1>
    <div class="detail-meta"><span class="maint-status" data-status={data.maintenance.status}>{data.maintenance.status.replace('_', ' ')}</span> · {data.maintenance.when}</div>
    {#if data.maintenance.body}<div class="ds-card detail-card"><div class="iu-body"><LinkedText text={data.maintenance.body} /></div></div>{/if}
  </section>
</Shell>
