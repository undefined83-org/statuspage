<script lang="ts">
  import ForecastCard from './ForecastCard.svelte';
  import Icon from './Icon.svelte';
  import {forecast,type SubscriptionContext} from '$lib/subscriptions';
  let {slug,context,mode='full',incident,initialIds=[],initialType='page',problem:initialProblem=null,email:initialEmail=''}:
    {slug:string;context:SubscriptionContext;mode?:'full'|'sheet'|'incident'|'watch'|'access';incident?:SubscriptionContext['incidents'][number];initialIds?:string[];initialType?:string;problem?:string|null;email?:string}=$props();
  let choice=$state<string|null>(null), picks=$state<string[]|null>(null),email=$state<string|null>(null),problem=$state<string|null>(null),sent=$state(false),sending=$state(false);
  const type=$derived(mode==='access'?'manage':choice??initialType),ids=$derived(picks??initialIds),address=$derived(email??initialEmail),error=$derived(problem??initialProblem);
  const all=$derived(context.groups.flatMap(g=>g.components));
  const count=$derived(forecast(context.events,type==='page'?null:ids));
  const everything=$derived(forecast(context.events,null));
  function pick(id:string,checked:boolean){const current=type==='page'?all.map(c=>c.id):ids;picks=checked?[...current.filter(i=>i!==id),id]:current.filter(i=>i!==id);choice='components';}
  function pickGroup(group:string[],checked:boolean){const current=type==='page'?all.map(c=>c.id):ids;picks=checked?[...new Set([...current,...group])]:current.filter(i=>!group.includes(i));choice='components';}
  function preset(value:'all'|'trouble'|'clear'){choice=value==='all'?'page':'components';picks=value==='all'?all.map(c=>c.id):value==='trouble'?all.filter(c=>c.status && ['degraded','partial_outage','major_outage','maintenance'].includes(c.status)).map(c=>c.id):[];}
  async function submit(event:SubmitEvent){
    event.preventDefault();sending=true;problem=null;
    const form=event.currentTarget as HTMLFormElement;
    try{
      const data = new FormData(form);
      const response = await fetch(form.action, {
        method: 'POST',
        body: data,
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if(response.status===202)sent=true;
      else if(response.status===429)problem='Too many attempts. Please try again in a minute.';
      else {const text=await response.json().catch(()=>null);problem=text?.message??'Subscribing failed. Please try again later.';}
    }catch{problem='Subscribing failed. Check your connection and try again.';}finally{sending=false;}
  }
</script>

{#if sent}
  <div class="ds-card sub-sent" role="status">
    <span class="sub-success"><Icon name="check" size={24}/></span>
    <h1 class="detail-title">Check your inbox</h1>
    <p>If this address can be subscribed, a confirmation link is on its way to <strong>{address}</strong>. Nothing starts until you confirm.</p>
    <div class="sub-chips">{type==='manage'?'Your email preferences':type==='incident'?incident?.title:type==='page'?'Everything on this page':all.filter(c=>ids.includes(c.id)).map(c=>c.name).join(', ')}</div>
    <p class="sub-fine">The link works for 72 hours. No email? Check spam, or try again in 10 minutes.</p>
    <div class="sub-actions"><button class="ds-btn ds-btn--secondary" onclick={()=>sent=false}>Change picks</button><a class="ds-btn ds-btn--primary" href="/subscribe?page={encodeURIComponent(slug)}&done=1">Back to status</a></div>
  </div>
{:else}
<form class="subscription-form sub-{mode}" method="post" action="/api/v1/subscribe" onsubmit={submit}>
  <input type="hidden" name="page" value={slug}/>
  <input type="hidden" name="mode" value={mode}/>
  {#if mode==='access'}
    <input type="hidden" name="type" value="manage"/>
    <p>Enter your address to receive a link to all your email preferences.</p>
  {:else if mode==='incident' && incident}
    <input type="hidden" name="incident_id" value={incident.id}/>
    <div class="sub-scope" role="radiogroup" aria-label="What to follow">
      <label><input type="radio" name="type" value="incident" checked={type==='incident'} onchange={()=>choice='incident'}/><span>This incident<small>until it's resolved</small></span></label>
      {#if incident.component_ids.length}<label><input type="radio" name="type" value="components" checked={type==='components'} onchange={()=>{choice='components';picks=incident.component_ids;}}/><span>{all.filter(c=>incident.component_ids.includes(c.id)).map(c=>c.name).join(', ')}<small>this and future incidents</small></span></label>{/if}
      <label><input type="radio" name="type" value="page" checked={type==='page'} onchange={()=>choice='page'}/><span>Everything<small>all {all.length} services</small></span></label>
    </div>
    {#each incident.component_ids as id}<input type="hidden" name="component_ids" value={id}/>{/each}
  {:else}
    {#if mode==='full'}
      <ForecastCard {count} {everything}/>
      <div class="sub-presets"><button class="ds-btn ds-btn--secondary" type="button" onclick={()=>preset('all')}>Everything · ≈{everything.monthly}/mo</button><button class="ds-btn ds-btn--secondary" type="button" onclick={()=>preset('trouble')}>Services with trouble now · ≈{forecast(context.events,all.filter(c=>c.status && ['degraded','partial_outage','major_outage','maintenance'].includes(c.status)).map(c=>c.id)).monthly}/mo</button><button class="ds-btn ds-btn--ghost" type="button" onclick={()=>preset('clear')}>Clear</button></div>
    {/if}
    <div class="sub-segment" role="radiogroup" aria-label="Scope">
      <label><input type="radio" name="type" value="page" checked={type==='page'} onchange={()=>{choice='page';picks=all.map(c=>c.id);}}/>Everything</label>
      <label><input type="radio" name="type" value="components" checked={type==='components'} onchange={()=>choice='components'}/>Some services</label>
    </div>
    <div class="sub-picker">
      {#each context.groups as group}
        <fieldset class="ds-card sub-group"><legend>{group.name}</legend>
          <label class="sub-group-head"><input type="checkbox" aria-label="All {group.name}" checked={group.components.every(c=>type==='page'||ids.includes(c.id))} onchange={e=>pickGroup(group.components.map(c=>c.id),e.currentTarget.checked)}/>{group.name}<span class="sub-fine">{forecast(context.events,group.components.map(c=>c.id)).total} emails in 90 days</span></label>
          {#each group.components as component}
            {@const history=forecast(context.events,[component.id])}
            <label class="sub-component"><input type="checkbox" name="component_ids" value={component.id} checked={type==='page'||ids.includes(component.id)} onchange={e=>pick(component.id,e.currentTarget.checked)}/><span>{component.name}{#if component.status_label && component.status!=='operational'}<small>{component.status_label}</small>{/if}</span>
              {#if mode==='full'}<span class="sub-spark" aria-hidden="true">{#each history.weeks as n}<i class:lit={n>0}></i>{/each}</span><span class="sub-fine">{history.total?`${history.incidents} incidents · ${history.total} emails`:'No incidents'}</span>{/if}
            </label>
          {/each}
        </fieldset>
      {/each}
    </div>
    <noscript><button class="ds-btn ds-btn--secondary" type="submit" formmethod="get" formaction="/subscribe">Update email estimate</button></noscript>
  {/if}
  <div class:sub-dock={mode==='full'||mode==='watch'} class="sub-entry ds-card">
    {#if mode==='watch'}<div class="sub-watch-summary"><Icon name="bell" size={16}/><strong>{type==='page'||ids.length===all.length?'Watching everything':`${ids.length} services`}</strong><div class="sub-chips">{all.filter(c=>type==='page'||ids.includes(c.id)).map(c=>c.name).join(', ')}</div></div>{/if}
    <div class="sub-email-row"><input class="ds-field__input" type="email" name="email" value={address} oninput={e=>email=e.currentTarget.value} required autocomplete="email" placeholder="you@company.com" aria-label="Email address" disabled={sending}/><button class="ds-btn ds-btn--primary" type="submit" disabled={sending}>{sending?'Sending…':mode==='access'?'Send manage link':mode==='incident'?(type==='incident'?'Follow incident':'Email me'):mode==='full'?`Subscribe · ≈${count.monthly}/mo`:mode==='sheet'?(type==='page'?'Subscribe to everything':`Subscribe to ${ids.length} services`):'Email me'}</button></div>
    {#if error}<p class="sub-error" role="alert">{error}</p>{/if}
    {#if mode==='watch'}<p class="sub-fine">{context.incidents.filter(i=>type==='page'||i.component_ids.length===0||i.component_ids.some(id=>ids.includes(id))).length} of {context.incidents.length} incidents open now involve them</p>{/if}
    <p class="sub-fine">{type==='page'?'Whole page, including services added later. ':''}We email a confirmation link first. Every email has a one-click unsubscribe.</p>
  </div>
</form>
{/if}
