<script lang="ts">
 import type {PageData} from './$types';
 import SubscriptionScreen from '$lib/components/SubscriptionScreen.svelte';
 let {data}:{data:PageData}=$props();
</script>
<svelte:head><title>Subscribe to updates · {data.shell.name}</title><meta name="robots" content="noindex"/></svelte:head>
<SubscriptionScreen {...data}/>
