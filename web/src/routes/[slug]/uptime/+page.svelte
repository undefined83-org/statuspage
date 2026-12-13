<script lang="ts">
  import type { PageData } from './$types';
  import Shell from '$lib/components/Shell.svelte';
  let {data}:{data:PageData}=$props();
</script>
<svelte:head>
  <title>Uptime history · {data.shell.name}</title>
  <link rel="stylesheet" href="/static/uptime.css" />
  <script src="/static/uptime.js" defer></script>
</svelte:head>
<Shell shell={data.shell} current="uptime">{@html data.html}</Shell>
