<script lang="ts">
  import { linkSegments } from '$lib/links';
  let { text }: { text: string } = $props();
  const segments = $derived(linkSegments(text));
</script>

{#each segments as s, i (i)}{#if s.kind === 'link'}<a class="iu-link" href={s.href} rel="noopener noreferrer nofollow">{s.text}</a>{:else}{s.text}{/if}{/each}
