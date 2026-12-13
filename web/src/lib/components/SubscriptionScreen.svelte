<script lang="ts">
 import ForecastCard from './ForecastCard.svelte';
 import Shell from './Shell.svelte';
 import SubscriptionForm from './SubscriptionForm.svelte';
 import Icon from './Icon.svelte';
 import type {Shell as ShellData} from '$lib/shell';
 import type {SubscriptionContext} from '$lib/subscriptions';
 import {forecast} from '$lib/subscriptions';
 let {shell,context,state='form',email='',token='',type='page',ids=[],incidentId='',message='',status=200,manage,session=false,manageLink='/api/v1/subscribe/manage/session'}:
 {shell:ShellData;context:SubscriptionContext;state?:string;email?:string;token?:string;type?:string;ids?:string[];incidentId?:string;message?:string;status?:number;session?:boolean;manageLink?:string|null;manage?:{page:boolean;components:string[];incidents:{id:string;title:string;ended:boolean}[]}}=$props();
 const incident=$derived(context.incidents.find(i=>i.id===incidentId));
 const names=$derived(context.groups.flatMap(g=>g.components).filter(c=>ids.includes(c.id)).map(c=>c.name));
 const estimate=$derived(forecast(context.events,type==='page'?null:ids));
 const manageEstimate=$derived(forecast(context.events.filter(e=>manage && (manage.page || (manage.components.length>0 && (!e.component_ids.length||e.component_ids.some(id=>manage.components.includes(id)))) || (['incident_updated','incident_resolved'].includes(e.kind)&&manage.incidents.some(i=>!i.ended&&i.id===e.event_id)))),null));
</script>
<Shell {shell} current="none">
 <section class="section subscription-screen">
 <a class="detail-back" href={shell.home}>← Current status</a>
 {#if state==='form'||state==='sheet'||state==='watch'||state==='access'||state==='incident'}
   <h1 class="detail-title">{state==='sheet'?'Email me about':state==='watch'?'Tap a bell to watch a service':state==='access'?'Manage emails':state==='incident'?'Follow the incident':'Subscribe to updates'}</h1>
   {#if state==='form'}<p class="sub-intro">Pick what you want to hear about. The chart shows what your picks would have sent you over the last 90 days.</p>{/if}
   <SubscriptionForm slug={shell.slug} {context} mode={state==='form'?'full':state==='incident'?'incident':state==='access'?'access':state==='watch'?'watch':'sheet'} {incident} initialType={type} initialIds={ids} {email} problem={message||null}/>
   {#if state==='sheet'}<div class="sub-alternatives"><p class="sub-fine">Only care about what's broken now?</p>{#each context.incidents as i}<a class="ds-card" href="{shell.base}/incidents/{i.id}?follow=1">{i.title}<span>Follow →</span></a>{/each}</div><a class="detail-back" href="{shell.base}/subscribe">See email estimate →</a>{/if}
 {:else if state==='manage' && manage}
   <h1 class="detail-title">Your emails</h1><p class="detail-meta"><strong>{email}</strong> · opened from the link in your email</p>
   {#if message}<p role="status" class="sub-saved">{message}</p>{/if}
   <form method="post" action="/api/v1/subscribe/manage/{session?'session':token}" class="sub-manage">
    <div class="sub-manage-forecast"><ForecastCard count={manageEstimate} everything={forecast(context.events,null)}/></div>
    <h2 class="section-title">Following <small>ends on its own when resolved</small></h2>
    <div class="ds-card">{#each manage.incidents as i}<label class="sub-component"><input type="checkbox" name="incident_ids" value={i.id} checked={!i.ended} disabled={i.ended}/><span>{i.title}<small>{i.ended?'Resolved · following ended automatically':'Following this incident'}</small></span></label>{:else}<p class="sub-fine sub-pad">You aren't following any open incident.</p>{/each}</div>
    <h2 class="section-title">Always email me about</h2>
    <div class="ds-card"><label class="sub-component"><input type="checkbox" name="whole_page" value="1" checked={manage.page}/>Everything, including services added later</label>{#each context.groups as group}<div class="sub-group-head">{group.name}</div>{#each group.components as c}<label class="sub-component"><input type="checkbox" name="component_ids" value={c.id} checked={manage.components.includes(c.id)}/>{c.name}</label>{/each}{/each}</div>
    <p class="sub-manage-status sub-fine" role="status">Changes save as you make them</p>
    <div class="sub-actions"><button class="ds-btn ds-btn--primary">Save changes</button><button class="ds-btn ds-btn--ghost sub-danger" name="unsubscribe" value="1">Unsubscribe from everything</button></div>
   </form>
 {:else}
   <div class="ds-card sub-lifecycle" role="status">
    <span class="sub-success"><Icon name={state==='expired'?'alert':state==='confirm'?'bell':'check'} size={26}/></span>
    <h1 class="detail-title">{state==='sent'?'Check your inbox':state==='confirm'?'Confirm your subscription':state==='confirmed'?(type==='manage'?"Your email preferences are ready":type==='incident'?"You're following this incident":"You're subscribed"):state==='already'?'Already confirmed':state==='unsubscribed'?'Unsubscribed':state==='unsubscribe'?'Unsubscribe from everything?':state==='expired'?'This link has expired':'Link not valid'}</h1>
    {#if state==='sent'}
     <p>If this address can be subscribed, a confirmation link is on its way to <strong>{email}</strong>. Nothing starts until you confirm.</p><div class="sub-chips">{type==='manage'?'Your email preferences':type==='incident'?(incident?.title??'This incident'):type==='page'?'Everything on this page':names.join(', ')}</div><p class="sub-fine">The link works for 72 hours. No email? Check spam, or try again in 10 minutes.</p>
     <div class="sub-actions"><a class="ds-btn ds-btn--secondary" href="{shell.base}/subscribe">Change picks</a><a class="ds-btn ds-btn--primary" href={shell.home}>Back to status</a></div>
    {:else if state==='confirm'}
     <p><strong>{email}</strong> {type==='manage'?'can open':'will get emails about'} {type==='incident'?(incident?.title??'this incident'):type==='components'?names.join(', '):type==='manage'?'your email preferences':'everything on this page'}.</p>
     {#if type==='incident'}<p class="sub-fine">The next update will be emailed to you. You'll get one last email when it's resolved.</p>{:else if type!=='manage'}<p class="sub-number">≈{estimate.monthly}<small> emails a month</small></p><p class="sub-fine">Based on {estimate.total} recorded notices in the last 90 days.</p>{/if}
     <form method="post"><button class="ds-btn ds-btn--primary">{type==='manage'?'Open preferences':type==='incident'?'Follow incident':'Confirm subscription'}</button></form>
    {:else if state==='unsubscribe'}<p>Stop every page, service and incident email for <strong>{email}</strong>.</p><form method="post"><button class="ds-btn ds-btn--primary">Unsubscribe</button></form>
    {:else if state==='confirmed'||state==='already'}{#if state==='confirmed'&&type!=='manage'}<div class="sub-chips">{type==='manage'?'Your email preferences':type==='incident'?(incident?.title??'This incident'):type==='page'?'Everything on this page':names.join(', ')}</div>{#if type!=='incident'}<ForecastCard count={estimate} everything={forecast(context.events,null)}/>{/if}{/if}<p>{type==='incident'?"You'll get updates until this incident is resolved.":'Every email links to your preferences and a one-click unsubscribe.'}</p>{#if manageLink}<a class="ds-btn ds-btn--primary" href={manageLink}>Manage emails</a>{:else}<p class="sub-fine">Open the Manage emails link in your confirmation email to change your preferences.</p>{/if}
    {:else if state==='unsubscribed'}<p><strong>{email}</strong> won't get any more emails from {shell.name} Status.</p><a class="ds-btn ds-btn--secondary" href="{shell.base}/subscribe">Resubscribe</a>
    {:else}<p>{message||'It may have expired or already been used. Ask for a fresh link to start receiving updates.'}</p>{#if ids.length}<a class="ds-btn ds-btn--primary" href={`${shell.base}/subscribe?type=components${ids.map(id=>`&component_ids=${id}`).join('')}`}>Email me about these services</a>{:else}<a class="ds-btn ds-btn--primary" href="{shell.base}/subscribe">Get a new link</a>{/if}{/if}
   </div>
 {/if}
 </section>
</Shell>
