<script lang="ts">
  import type { IncidentUpdateView } from '$lib/contract/contract';
  import LinkedText from './LinkedText.svelte';
  let { updates }: { updates: IncidentUpdateView[] } = $props();
</script>

<!--
  Shared by the active-incident block and the past-incident disclosure, exactly
  as `_macros.html` shared it in Tera. Ported markup-for-markup: `.iu`, `.iu-line`,
  `.iu-state`, `.iu-time`, `.iu-body`. `public/static/status.css` styles these
  class names, so the port is only correct if the structure is. Bodies are text;
  only safe http(s) links become anchors (`LinkedText`, status-page#36).
-->
{#each updates as u, idx (idx)}
  <div class="iu">
    <div class="iu-line"><span class="iu-state">{u.state}</span><span class="iu-time">{u.time}</span></div>
    <div class="iu-body"><LinkedText text={u.body} /></div>
  </div>
{/each}
