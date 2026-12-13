<script lang="ts">
  import type { PageData } from "./$types";
  import Page from "../../[slug]/maintenances/[maintenance]/+page.svelte";
  let { data }: { data: PageData } = $props();
</script>

<Page {data} />
