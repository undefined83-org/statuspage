<script lang="ts">
 import {onMount} from 'svelte';
 import Icon from './Icon.svelte';
 import SubscriptionForm from './SubscriptionForm.svelte';
 import type {SubscriptionContext} from '$lib/subscriptions';
 let {slug,context,onclose}:{slug:string;context:SubscriptionContext;onclose:()=>void}=$props();
 let dialog:HTMLDialogElement;
 onMount(()=>{dialog.showModal();return ()=>dialog.close();});
</script>
<dialog bind:this={dialog} class="sub-dialog ds-card" onclose={onclose} onclick={e=>{if(e.target===dialog)onclose();}} onkeydown={e=>{if(e.key==='Escape')onclose();}}>
 <div class="sub-dialog-head"><strong>Email me about</strong><button class="ds-btn ds-btn--ghost" aria-label="Close" onclick={onclose}><Icon name="close" size={18}/></button></div>
 <SubscriptionForm {slug} {context} mode="sheet"/>
 <div class="sub-alternatives"><p class="sub-fine">Only care about what's broken now?</p>{#each context.incidents as i}<a class="ds-card" href="/subscribe?page={encodeURIComponent(slug)}&mode=incident&incident_id={i.id}">{i.title}<span>Follow →</span></a>{/each}</div>
 <a class="detail-back" href="/subscribe?page={encodeURIComponent(slug)}">See email estimate →</a>
</dialog>
