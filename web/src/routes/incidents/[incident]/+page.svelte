<script lang="ts">
  import type { PageData } from "./$types";
  import Page from "../../[slug]/incidents/[incident]/+page.svelte";
  let { data }: { data: PageData } = $props();
</script>

<Page {data} />
