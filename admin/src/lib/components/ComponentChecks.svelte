<script lang="ts">
	import { m } from '$lib/paraglide/messages.js';
	import { getLocale } from '$lib/paraglide/runtime.js';
	import { api, schemas, send, type ComponentSummary, type Source } from '$lib/api';
	import { configFrom, configOf, emptyForm, formOf, intervals, kinds, targetOf, type CheckForm, type Kind } from '$lib/check-form';

	let {
		component,
		checks,
		busy,
		save
	}: {
		component: ComponentSummary;
		checks: Source[];
		busy: boolean;
		/** Runs a change, reloads the checks and shows `message`. Resolves to whether it worked. */
		save: (work: () => Promise<unknown>, message: string) => Promise<boolean>;
	} = $props();

	/** '' shows no form, 'new' the add form, otherwise the id of the check being changed. */
	let editing = $state('');
	let form = $state<CheckForm>(emptyForm());

	const kindLabel: Record<Kind, () => string> = {
		http: m.check_kind_http,
		tcp: m.check_kind_tcp,
		tls: m.check_kind_tls,
		dns: m.check_kind_dns
	};

	function every(seconds: number): string {
		const [value, unit] =
			seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second'];
		return new Intl.NumberFormat(getLocale(), { style: 'unit', unit, unitDisplay: 'long' }).format(value);
	}
	const at = (time: string) =>
		new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(time));

	function result(check: Source): string {
		if (!check.enabled) return m.check_stopped();
		const last = check.last_check;
		if (!last) return m.check_waiting();
		const detail = last.detail ?? {};
		const time = at(last.observed_at);
		if (last.status === 'operational') return m.check_up({ time });
		const code = typeof detail.http_status === 'number' ? m.check_http_status({ status: detail.http_status }) : '';
		const days = typeof detail.days_left === 'number' ? m.check_days_left({ count: detail.days_left }) : '';
		// A wrong HTTP status says which one; other failures have their own words.
		const said = 'expect_status' in detail ? code : detail.reason;
		const reason = [detail.error, said, code, days].find((part) => typeof part === 'string' && part) ?? m.check_no_reason();
		return last.status === 'degraded' ? m.check_degraded({ reason: String(reason), time }) : m.check_down({ reason: String(reason), time });
	}

	function open(check?: Source) {
		form = check ? formOf(check) : emptyForm();
		editing = check?.id ?? 'new';
	}

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		const check = checks.find((item) => item.id === editing);
		const done = check
			? await save(
					() =>
						api(`/sources/${check.id}`, schemas.SourceSummary, {
							method: 'PATCH',
							body: send(schemas.SourcePatchRequest, {
								config: configFrom(form, configOf(check)),
								interval_seconds: form.interval
							})
						}),
					m.check_saved()
				)
			: await save(
					() =>
						api(`/components/${component.id}/sources`, schemas.Created, {
							method: 'POST',
							body: send(schemas.SourceCreateRequest, {
								kind: form.kind,
								config: configFrom(form),
								interval_seconds: form.interval
							})
						}),
					m.check_added()
				);
		if (done) editing = '';
	}

	const toggle = (check: Source) =>
		save(
			() =>
				api(`/sources/${check.id}`, schemas.SourceSummary, {
					method: 'PATCH',
					body: send(schemas.SourcePatchRequest, { enabled: !check.enabled })
				}),
			check.enabled ? m.check_stopped_notice() : m.check_started_notice()
		);
</script>

{#snippet fields()}
	<form onsubmit={submit} aria-label={editing === 'new' ? m.check_add() : m.check_edit()}>
		<div class="grid">
			{#if editing === 'new'}
				<label class="full">
					<span>{m.check_kind()}</span>
					<select bind:value={form.kind}>
						{#each kinds as kind (kind)}<option value={kind}>{kindLabel[kind]()}</option>{/each}
					</select>
				</label>
			{/if}
			{#if form.kind === 'http'}
				<label class="full">
					<span>{m.check_url()}</span>
					<input type="url" bind:value={form.address} required pattern="https?://.+" placeholder={m.check_url_example()} />
				</label>
			{:else}
				<label class:full={form.kind === 'dns'}>
					<span>{m.check_host()}</span>
					<input bind:value={form.address} required pattern="[^\s\/]+" placeholder={m.check_host_example()} autocapitalize="none" spellcheck="false" />
				</label>
				{#if form.kind !== 'dns'}
					<label>
						<span>{m.check_port()}</span>
						<input
							type="number"
							bind:value={form.port}
							required={form.kind === 'tcp'}
							min="1"
							max="65535"
							placeholder={form.kind === 'tls' ? '443' : '5432'}
						/>
					</label>
				{/if}
			{/if}
			<label class="full">
				<span>{m.check_interval()}</span>
				<select bind:value={form.interval}>
					{#each [...new Set([...intervals, form.interval])].sort((a, b) => a - b) as seconds (seconds)}
						<option value={seconds}>{every(seconds)}</option>
					{/each}
				</select>
			</label>
		</div>
		<div class="actions">
			<button disabled={busy}>{editing === 'new' ? m.check_add() : m.check_save()}</button>
			<button type="button" class="quiet" onclick={() => (editing = '')}>{m.check_cancel()}</button>
		</div>
	</form>
{/snippet}

<details>
	<summary>
		{checks.length ? m.checks_count({ count: checks.length }) : m.checks_none()}<span class="sr-only"> {component.name}</span>
	</summary>
	{#if checks.length}
		<ul>
			{#each checks as check (check.id)}
				<li>
					{#if editing === check.id}
						{@render fields()}
					{:else}
						<strong>{targetOf(check) || m.check_no_address()}</strong>
						<small>{kindLabel[check.kind]()} · {m.check_every({ interval: every(check.interval_seconds) })}</small>
						<small class:bad={check.enabled && check.last_check?.status === 'major_outage'}>{result(check)}</small>
						<div class="actions">
							<button type="button" class="quiet" disabled={busy} onclick={() => open(check)}>{m.check_edit()}</button>
							<button type="button" class="quiet" disabled={busy} onclick={() => toggle(check)}>
								{check.enabled ? m.check_stop() : m.check_start()}
							</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if checks.length > 0 && !component.status_override && checks.every((check) => !check.enabled)}<p>{m.checks_all_stopped()}</p>{/if}
	{#if editing === 'new'}
		{@render fields()}
	{:else}
		<button type="button" class="quiet" disabled={busy} onclick={() => open()}>{m.check_add()}</button>
	{/if}
</details>

<style>
	details { flex-basis: 100%; min-width: 0; }
	summary {
		width: fit-content;
		min-height: 2.75rem;
		display: list-item;
		padding: .6rem 0;
		color: var(--color-text-muted);
		font-size: .9rem;
		font-weight: 650;
		cursor: pointer;
	}
	ul { list-style: none; margin: 0 0 .75rem; padding: 0; }
	li { padding: .7rem 0; border-top: 1px solid var(--color-hairline); }
	strong, small { display: block; overflow-wrap: anywhere; }
	small, p { margin: .2rem 0 0; color: var(--color-text-muted); }
	p { margin-bottom: .75rem; font-size: .9rem; }
	.bad { color: var(--color-danger); font-weight: 650; }
	form { display: grid; gap: .85rem; padding-top: .7rem; border-top: 1px solid var(--color-hairline); }
	li form { padding: 0; border: 0; }
	.grid { display: grid; grid-template-columns: minmax(0, 1fr) 8rem; gap: .85rem; }
	.full { grid-column: 1 / -1; }
	label { display: grid; gap: .35rem; color: var(--color-text); font-weight: 650; font-size: .9rem; }
	input, select {
		width: 100%;
		min-height: 2.75rem;
		padding: .6rem .7rem;
		border: 1px solid var(--color-border);
		border-radius: .5rem;
		background: var(--color-surface);
		color: var(--color-text);
	}
	.actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .6rem; }
	form .actions { margin: 0; }
	button {
		min-height: 2.75rem;
		padding: .6rem 1rem;
		border: 1px solid transparent;
		border-radius: .5rem;
		background: var(--color-accent);
		color: var(--color-accent-contrast);
		font-weight: 750;
		cursor: pointer;
	}
	button.quiet { border-color: var(--color-border); background: transparent; color: var(--color-text); }
	button:disabled { opacity: .55; cursor: wait; }
	details[open] { padding-bottom: .6rem; }
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}
</style>
