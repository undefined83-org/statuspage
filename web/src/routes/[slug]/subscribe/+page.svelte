<script lang="ts">
 import type {PageData} from './$types';
 import SubscriptionScreen from '$lib/components/SubscriptionScreen.svelte';
 let {data}:{data:PageData}=$props();
</script>
<SubscriptionScreen {...data}/>
