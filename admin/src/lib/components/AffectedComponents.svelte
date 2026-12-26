<script lang="ts">
	import type { ComponentSummary } from '$lib/api';

	/** Affected component id → status to set ('' keeps the current status). */
	let { components, value = $bindable({}) }: { components: ComponentSummary[]; value: Record<string, string> } = $props();

	const statuses = [
		['operational', 'Operational'],
		['degraded', 'Degraded'],
		['partial_outage', 'Partial outage'],
		['major_outage', 'Major outage'],
		['maintenance', 'Maintenance']
	] as const;

	function toggle(id: string, on: boolean) {
		const next = { ...value };
		if (on) next[id] = '';
		else delete next[id];
		value = next;
	}
</script>

<fieldset class="affected">
	<legend>Affected components</legend>
	{#if components.length === 0}
		<p class="empty">Whole page</p>
	{:else}
		<ul>
			{#each components as component (component.id)}
				{@const on = component.id in value}
				<li class:on>
					<label class="pick">
						<input type="checkbox" checked={on} onchange={(event) => toggle(component.id, event.currentTarget.checked)} />
						<span>{component.name}</span>
					</label>
					{#if on}
						<label class="status">
							<span class="sr-only">Status of {component.name}</span>
							<select bind:value={value[component.id]}>
								<option value="">Keep {component.status.replace('_', ' ')}</option>
								{#each statuses as [status, label]}<option value={status}>{label}</option>{/each}
							</select>
						</label>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
</fieldset>

<style>
	.affected { margin: 0; padding: 0; border: 0; min-width: 0; }
	legend { padding: 0; margin-bottom: .35rem; color: var(--color-text); font-weight: 650; font-size: .9rem; }
	ul { list-style: none; margin: 0; padding: 0; border: 1px solid var(--color-border); border-radius: .5rem; overflow: hidden; }
	li { display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-height: 2.9rem; padding: .3rem .7rem; border-bottom: 1px solid var(--color-hairline); }
	li:last-child { border-bottom: 0; }
	li.on { background: var(--color-accent-soft); }
	.pick { display: flex; align-items: center; gap: .6rem; font-weight: 600; flex: 1; min-width: 0; cursor: pointer; }
	.pick input { width: 1.15rem; min-height: 1.15rem; height: 1.15rem; margin: 0; flex: none; }
	.pick span { overflow-wrap: anywhere; }
	.status { flex: none; width: 11rem; }
	.status select { min-height: 2.3rem; padding: .3rem .5rem; }
	.empty { margin: 0; color: var(--color-text-muted); }
	.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
	@media (max-width: 23.5rem) {
		li { flex-wrap: wrap; }
		.status { width: 100%; }
	}
</style>
