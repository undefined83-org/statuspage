<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import AffectedComponents from '$lib/components/AffectedComponents.svelte';
	import ComponentChecks from '$lib/components/ComponentChecks.svelte';
	import { m } from '$lib/paraglide/messages.js';
	import type { z } from 'zod';
	import {
		api,
		apiNoContent,
		ApiError,
		errorMessage,
		schemas,
		send,
		signOutSession,
		type IncidentTemplate,
		type IncidentSummary,
		type MaintenanceSummary,
		type NotificationRow,
		type NotificationsView,
		type PageDetail,
		type PageSummary,
		type Source
	} from '$lib/api';

	let pages = $state<PageSummary[]>([]);
	let selectedPageId = $state('');
	let detail = $state<PageDetail | null>(null);
	/** Null when the account may not see checks (global admins only). */
	let checks = $state<Source[] | null>(null);
	let checkTimer: ReturnType<typeof setTimeout> | undefined;
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	let notice = $state('');

	let pageName = $state('');
	let pageSlug = $state('');
	let pageBrand = $state('#2f6fdb');
	let pageDark = $state('system');
	let componentName = $state('');
	let componentDescription = $state('');
	let componentGroup = $state('');
	let incidentTitle = $state('');
	let incidentBody = $state('');
	let incidentImpact = $state<IncidentSummary['impact']>('minor');
	let incidentAffected = $state<Record<string, string>>({});
	let incidentStatus = $state<IncidentSummary['status']>('investigating');
	let templates = $state<IncidentTemplate[]>([]);
	let templateId = $state('');
	let updateAffected = $state<Record<string, string>>({});
	let updateLinked: string[] = [];
	let updateIncidentId = $state('');
	let updateIncidentStatus = $state<IncidentSummary['status']>('identified');
	let updateIncidentBody = $state('');
	let maintenanceTitle = $state('');
	let maintenanceBody = $state('');
	let maintenanceStart = $state('');
	let maintenanceEnd = $state('');
	let maintenanceRrule = $state('');
	let editMaintenanceId = $state('');
	let editMaintenanceTitle = $state('');
	let editMaintenanceBody = $state('');
	let editMaintenanceStart = $state('');
	let editMaintenanceEnd = $state('');
	let editMaintenanceStatus = $state<MaintenanceSummary['status']>('scheduled');
	let editMaintenanceRrule = $state('');
	let editMaintenanceRecurring = $state(false);
	let maintenanceAutoStart = $state(true);
	let maintenanceAutoComplete = $state(true);
	let editMaintenanceAutoStart = $state(true);
	let editMaintenanceAutoComplete = $state(true);
	let notifications = $state<NotificationsView | null>(null);
	let notificationsError = $state('');
	let detailLoadId = 0;
	let detailAbort: AbortController | null = null;

	const notificationKinds: Record<NotificationRow['kind'], string> = {
		verify: 'Verification email',
		incident_created: 'Incident created',
		incident_updated: 'Incident updated',
		incident_resolved: 'Incident resolved',
		maintenance_scheduled: 'Maintenance scheduled',
		maintenance_reminder: 'Maintenance reminder',
		maintenance_started: 'Maintenance started',
		maintenance_completed: 'Maintenance completed'
	};
	let attentionRows = $derived(
		(notifications?.rows ?? []).filter((row) => ['failed', 'pending', 'sending'].includes(row.state))
	);

	async function runAction(work: () => Promise<void>) {
		busy = true;
		error = '';
		notice = '';
		try {
			await work();
		} catch (cause) {
			failAction(cause);
		} finally {
			busy = false;
		}
	}

	function failAction(cause: unknown) {
		error = errorMessage(cause);
	}

	async function loadPages(preferredId = selectedPageId) {
		loading = true;
		error = '';
		try {
			pages = await api('/pages', schemas.PageList);
			selectedPageId = preferredId && pages.some((page) => page.id === preferredId)
				? preferredId
				: (pages[0]?.id ?? '');
			await loadDetail();
		} catch (cause) {
			failAction(cause);
			detail = null;
		} finally {
			loading = false;
		}
	}

	function isAbortError(cause: unknown): boolean {
		return cause instanceof DOMException && cause.name === 'AbortError';
	}

	async function loadDetail() {
		const loadId = ++detailLoadId;
		detailAbort?.abort();
		const pageId = selectedPageId;
		if (!pageId) {
			detailAbort = null;
			detail = null;
			notifications = null;
			templates = [];
			return;
		}
		const controller = new AbortController();
		detailAbort = controller;
		const nextDetail = await api(`/pages/${pageId}`, schemas.PageDetail, { signal: controller.signal });
		if (loadId !== detailLoadId) return;
		detail = nextDetail;
		// Selections that no longer name a component on this page are dropped.
		const known = new Set(detail.components.map((component) => component.id));
		const keep = (affected: Record<string, string>) =>
			Object.fromEntries(Object.entries(affected).filter(([id]) => known.has(id)));
		incidentAffected = keep(incidentAffected);
		updateAffected = keep(updateAffected);
		if (updateIncidentId && !detail.incidents.some((incident) => incident.id === updateIncidentId)) {
			updateIncidentId = '';
		}
		await Promise.all([
			loadNotifications(pageId, loadId, controller.signal),
			loadTemplates(pageId, loadId, controller.signal),
			loadChecks()
		]);
	}

	async function loadChecks() {
		const page = selectedPageId;
		try {
			const list = await api(`/pages/${page}/sources`, schemas.SourceList);
			// Another page was chosen meanwhile: its own request answers for it.
			if (page === selectedPageId) checks = list;
		} catch (cause) {
			if (page !== selectedPageId) return;
			checks = null;
			if (!(cause instanceof ApiError && cause.status === 403)) failAction(cause);
		}
	}

	async function saveCheck(work: () => Promise<unknown>, message: string) {
		let done = false;
		await runAction(async () => {
			await work();
			done = true;
			notice = message;
			await refreshStatus();
		});
		// A changed check runs within seconds: show its result without a reload.
		if (done) followChecks(selectedPageId, 6);
		return done;
	}

	async function refreshStatus() {
		const page = await api(`/pages/${selectedPageId}`, schemas.PageDetail);
		if (detail?.id === page.id) detail = page;
		await loadChecks();
	}

	function followChecks(page: string, times: number) {
		clearTimeout(checkTimer);
		if (!times) return;
		checkTimer = setTimeout(async () => {
			if (page !== selectedPageId) return;
			try {
				if (!busy) await refreshStatus();
				followChecks(page, times - 1);
			} catch (cause) {
				failAction(cause);
			}
		}, 4000);
	}
	onDestroy(() => clearTimeout(checkTimer));

	/** Optional: without templates the incident form works as before. */
	async function loadTemplates(pageId = selectedPageId, loadId = detailLoadId, signal?: AbortSignal) {
		if (!pageId) {
			templates = [];
			return;
		}
		try {
			const next = await api(`/pages/${pageId}/incident-templates`, schemas.IncidentTemplateList, { signal });
			if (loadId !== detailLoadId) return;
			templates = next;
		} catch (cause) {
			if (loadId !== detailLoadId || isAbortError(cause)) return;
			templates = [];
		}
		if (templateId && !templates.some((template) => template.id === templateId)) templateId = '';
	}

	/** Fills the incident form from a template; every field stays editable. */
	function chooseTemplate() {
		const template = templates.find((item) => item.id === templateId);
		if (!template) return;
		incidentTitle = template.title;
		incidentBody = template.body;
		incidentImpact = template.impact;
		incidentStatus = template.status;
		const known = new Set(detail?.components.map((component) => component.id) ?? []);
		incidentAffected = Object.fromEntries(
			[
				...template.component_ids.map((id) => [id, ''] as const),
				...Object.entries(template.components)
			].filter(([id]) => known.has(id))
		);
	}

	/** Loaded on its own: a failure here must not hide the rest of the workspace. */
	async function loadNotifications(pageId = selectedPageId, loadId = detailLoadId, signal?: AbortSignal) {
		if (!pageId) {
			notifications = null;
			return;
		}
		try {
			const next = await api(`/pages/${pageId}/notifications`, schemas.NotificationsView, { signal });
			if (loadId !== detailLoadId) return;
			notifications = next;
			notificationsError = '';
		} catch (cause) {
			if (loadId !== detailLoadId || isAbortError(cause)) return;
			notifications = null;
			notificationsError = errorMessage(cause);
		}
	}

	async function notificationAction(path: string, message: string, schema: z.ZodType) {
		await runAction(async () => {
			await api(path, schema, { method: 'POST' });
			notice = message;
			await loadNotifications();
		});
	}

	async function selectPage() {
		const loadId = detailLoadId + 1;
		loading = true;
		error = '';
		try {
			await loadDetail();
		} catch (cause) {
			if (loadId !== detailLoadId || isAbortError(cause)) return;
			failAction(cause);
		} finally {
			if (loadId === detailLoadId) loading = false;
		}
	}

	async function signOut() {
		await runAction(async () => {
			await signOutSession();
			window.location.assign('/');
		});
	}

	async function createPage(event: SubmitEvent) {
		event.preventDefault();
		await runAction(async () => {
			const name = pageName.trim();
			const created = await api('/pages', schemas.Created, {
				method: 'POST',
				body: send(schemas.PageCreateRequest, {
					name,
					slug: pageSlug.trim(),
					branding: {
						brand: pageBrand,
						...(pageDark === 'system' ? {} : { dark: pageDark === 'dark' })
					}
				})
			});
			pageName = '';
			pageSlug = '';
			notice = m.page_created({ name });
			await loadPages(created.id);
		});
	}

	async function createComponent(event: SubmitEvent) {
		event.preventDefault();
		const page = detail;
		if (!page) return;
		await runAction(async () => {
			await api(`/pages/${page.id}/components`, schemas.Created, {
				method: 'POST',
				body: send(schemas.ComponentCreateRequest, {
					name: componentName.trim(),
					description: componentDescription.trim() || null,
					group: componentGroup.trim() || null
				})
			});
			componentName = '';
			componentDescription = '';
			componentGroup = '';
			notice = 'Component created.';
			await loadDetail();
		});
	}

	async function setComponentStatus(componentId: string, status: string) {
		await runAction(async () => {
			await api(`/components/${componentId}/status`, schemas.ComponentStatusResult, {
				method: 'POST',
				body: send(schemas.ComponentStatusRequest, { status: status || null })
			});
			notice = status ? 'Status override updated.' : 'Status override cleared.';
			await loadDetail();
		});
	}

	async function createIncident(event: SubmitEvent) {
		event.preventDefault();
		const page = detail;
		if (!page) return;
		await runAction(async () => {
			await api(`/pages/${page.id}/incidents`, schemas.Created, {
				method: 'POST',
				body: send(schemas.IncidentCreateRequest, {
					title: incidentTitle.trim(),
					body: incidentBody.trim(),
					impact: incidentImpact,
					status: incidentStatus,
					...componentFields(incidentAffected)
				})
			});
			incidentTitle = '';
			incidentBody = '';
			incidentAffected = {};
			incidentStatus = 'investigating';
			templateId = '';
			notice = m.incident_published();
			await loadDetail();
		});
	}

	/** The affected set and the statuses to set, as the incident API takes them. */
	function componentFields(affected: Record<string, string>, linked?: string[]) {
		const ids = Object.keys(affected);
		const same = linked !== undefined && ids.length === linked.length && ids.every((id) => linked.includes(id));
		return {
			// An untouched selection is not sent, so it cannot undo another admin's change.
			...(same ? {} : { component_ids: ids }),
			components: Object.fromEntries(Object.entries(affected).filter(([, status]) => status !== ''))
		};
	}

	function chooseIncident() {
		const incident = detail?.incidents.find((item) => item.id === updateIncidentId);
		updateLinked = incident?.component_ids ?? [];
		updateAffected = Object.fromEntries(updateLinked.map((id) => [id, '']));
	}

	async function updateIncident(event: SubmitEvent) {
		event.preventDefault();
		if (!updateIncidentId) return;
		await runAction(async () => {
			await api(`/incidents/${updateIncidentId}/updates`, schemas.Created, {
				method: 'POST',
				body: send(schemas.IncidentUpdateCreateRequest, {
					status: updateIncidentStatus,
					body: updateIncidentBody.trim(),
					...componentFields(updateAffected, updateLinked)
				})
			});
			updateIncidentBody = '';
			notice = updateIncidentStatus === 'resolved' ? 'Incident resolved.' : 'Incident updated.';
			await loadDetail();
			chooseIncident();
		});
	}

	function asRfc3339(value: string) {
		return new Date(value).toISOString();
	}

	function asLocalInput(value: string) {
		const date = new Date(value);
		const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
		return local.toISOString().slice(0, 16);
	}

	function chooseMaintenance() {
		const maintenance = detail?.maintenances.find((item) => item.id === editMaintenanceId);
		if (!maintenance) return;
		editMaintenanceTitle = maintenance.title;
		editMaintenanceBody = maintenance.body ?? '';
		editMaintenanceStart = asLocalInput(maintenance.scheduled_start);
		editMaintenanceEnd = asLocalInput(maintenance.scheduled_end);
		editMaintenanceStatus = maintenance.status;
		editMaintenanceRrule = maintenance.rrule ?? '';
		editMaintenanceRecurring = Boolean(maintenance.rrule);
		editMaintenanceAutoStart = maintenance.auto_start ?? false;
		editMaintenanceAutoComplete = maintenance.auto_complete ?? false;
	}

	async function createMaintenance(event: SubmitEvent) {
		event.preventDefault();
		const page = detail;
		if (!page) return;
		await runAction(async () => {
			await api(`/pages/${page.id}/maintenances`, schemas.Created, {
				method: 'POST',
				body: send(schemas.MaintenanceCreateRequest, {
					title: maintenanceTitle.trim(),
					body: maintenanceBody.trim() || null,
					scheduled_start: asRfc3339(maintenanceStart),
					scheduled_end: asRfc3339(maintenanceEnd),
					status: 'scheduled',
					rrule: maintenanceRrule.trim() || null,
					// A series has no start or end to automate; the server ignores the flags there.
					...(maintenanceRrule.trim()
						? {}
						: { auto_start: maintenanceAutoStart, auto_complete: maintenanceAutoComplete })
				})
			});
			maintenanceRrule = '';
			maintenanceTitle = '';
			maintenanceBody = '';
			maintenanceStart = '';
			maintenanceEnd = '';
			maintenanceAutoStart = true;
			maintenanceAutoComplete = true;
			notice = m.maintenance_published();
			await loadDetail();
		});
	}

	async function updateMaintenance(event: SubmitEvent) {
		event.preventDefault();
		if (!editMaintenanceId) return;
		await runAction(async () => {
			await api(`/maintenances/${editMaintenanceId}`, schemas.Created, {
				method: 'PATCH',
				body: send(schemas.MaintenancePatchRequest, {
					title: editMaintenanceTitle.trim(),
					body: editMaintenanceBody.trim() || null,
					scheduled_start: asRfc3339(editMaintenanceStart),
					scheduled_end: asRfc3339(editMaintenanceEnd),
					status: editMaintenanceStatus,
					rrule: editMaintenanceRecurring ? editMaintenanceRrule.trim() : null,
					...(editMaintenanceRecurring
						? {}
						: { auto_start: editMaintenanceAutoStart, auto_complete: editMaintenanceAutoComplete })
				})
			});
			notice = m.maintenance_updated();
			await loadDetail();
		});
	}

	async function cancelMaintenance() {
		if (!editMaintenanceId) return;
		await runAction(async () => {
			await apiNoContent(`/maintenances/${editMaintenanceId}`, { method: 'DELETE' });
			editMaintenanceId = '';
			notice = m.maintenance_cancelled();
			await loadDetail();
		});
	}

	onMount(() => {
		void loadPages();
		return () => detailAbort?.abort();
	});
</script>

<svelte:head>
	<title>Status page admin</title>
	<meta name="description" content="Manage public status pages, components, and incidents" />
</svelte:head>

<a class="skip-link" href="#workspace">Skip to workspace</a>
<header class="topbar">
	<div>
		<p class="eyebrow">Operations</p>
		<h1>Status page admin</h1>
	</div>
	<nav aria-label="Admin account">
		<button type="button" class="sign-out" onclick={signOut} disabled={busy}>Sign out</button>
	</nav>
</header>

<main id="workspace">
	{#if error}<div class="message error" role="alert">{error}</div>{/if}
	{#if notice}<div class="message success" role="status">{notice}</div>{/if}

	<section class="card page-picker" aria-labelledby="page-picker-title">
		<div>
			<p class="eyebrow">Workspace</p>
			<h2 id="page-picker-title">Status page</h2>
		</div>
		{#if loading}
			<p aria-live="polite">Loading status pages…</p>
		{:else if pages.length > 0}
			<label>
				<span>Choose page</span>
				<select bind:value={selectedPageId} onchange={selectPage} disabled={busy}>
					{#each pages as page}<option value={page.id}>{page.name} — /{page.slug}</option>{/each}
				</select>
			</label>
		{:else}
			<p class="empty">No status pages yet. Create the first page below.</p>
		{/if}
	</section>

	<details class="card create-page" open={pages.length === 0}>
		<summary>Create a status page</summary>
		<form onsubmit={createPage}>
			<div class="form-grid">
				<label><span>Name</span><input bind:value={pageName} required maxlength="120" autocomplete="organization" /></label>
				<label><span>URL slug</span><input bind:value={pageSlug} required pattern="[a-z0-9]+(?:-[a-z0-9]+)*" placeholder="platform-status" /></label>
				<label><span>Brand color</span><input bind:value={pageBrand} type="color" /></label>
				<label><span>Theme</span><select bind:value={pageDark}><option value="system">Use visitor preference</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
			</div>
			<button disabled={busy}>Create page</button>
		</form>
	</details>

	{#if detail}
		<div class="workspace-grid">
			<section class="card wide" aria-labelledby="overview-title">
				<div class="section-head">
					<div><p class="eyebrow">Public page</p><h2 id="overview-title">{detail.name}</h2></div>
					<a class="secondary" href={`/${encodeURIComponent(detail.slug)}`} target="_blank" rel="noreferrer">Open public page</a>
				</div>
				<p class="muted">/{detail.slug} · {detail.components.length} components · {detail.incidents.length} recent incidents</p>
			</section>

			<section class="card" aria-labelledby="components-title">
				<h2 id="components-title">Components</h2>
				{#if detail.components.length === 0}
					<p class="empty">No components. Add the first monitored service.</p>
				{:else}
					<ul class="records">
						{#each detail.components as component (component.id)}
							<li class="component">
								<div><strong>{component.name}</strong><small>{component.group || 'Ungrouped'} · {component.status.replaceAll('_', ' ')}</small></div>
								<label class="compact"><span class="sr-only">Status override for {component.name}</span><select value={component.status_override ?? ''} onchange={(event) => setComponentStatus(component.id, event.currentTarget.value)} disabled={busy}><option value="">{m.status_from_checks()}</option><option value="operational">Operational</option><option value="degraded">Degraded</option><option value="partial_outage">Partial outage</option><option value="major_outage">Major outage</option><option value="maintenance">Maintenance</option></select></label>
								{#if checks}
									<ComponentChecks {component} {busy} save={saveCheck} checks={checks.filter((check) => check.component_id === component.id)} />
								{/if}
							</li>
						{/each}
					</ul>
				{/if}
				<details class="nested">
					<summary>Add component</summary>
					<form onsubmit={createComponent}>
						<label><span>Name</span><input bind:value={componentName} required maxlength="120" /></label>
						<label><span>Description</span><input bind:value={componentDescription} maxlength="240" /></label>
						<label><span>Group</span><input bind:value={componentGroup} maxlength="120" /></label>
						<button disabled={busy}>Add component</button>
					</form>
				</details>
			</section>

			<section class="card" aria-labelledby="incidents-title">
				<h2 id="incidents-title">Incidents</h2>
				{#if detail.incidents.length === 0}
					<p class="empty">No incidents for this page.</p>
				{:else}
					<ul class="records">
						{#each detail.incidents as incident}
							<li><div><strong>{incident.title}</strong><small>{incident.impact} · {incident.status}</small></div></li>
						{/each}
					</ul>
				{/if}
				<details class="nested">
					<summary>{m.incident_create()}</summary>
					<form onsubmit={createIncident}>
						{#if templates.length > 0}
							<label><span>{m.incident_template()}</span><select bind:value={templateId} onchange={chooseTemplate}><option value="">{m.incident_template_none()}</option>{#each templates as template (template.id)}<option value={template.id}>{template.name}</option>{/each}</select></label>
						{/if}
						<label><span>{m.incident_title()}</span><input bind:value={incidentTitle} required maxlength="160" /></label>
						<label><span>{m.incident_initial_update()}</span><textarea bind:value={incidentBody} required rows="3"></textarea></label>
						<div class="form-grid">
							<label><span>{m.incident_impact()}</span><select bind:value={incidentImpact}><option value="minor">{m.impact_minor()}</option><option value="major">{m.impact_major()}</option><option value="critical">{m.impact_critical()}</option><option value="none">{m.impact_none()}</option></select></label>
						</div>
						<AffectedComponents components={detail.components} bind:value={incidentAffected} />
						<button disabled={busy}>{m.incident_publish()}</button>
					</form>
				</details>
				{#if detail.incidents.length > 0}
					<details class="nested">
						<summary>Update or resolve incident</summary>
						<form onsubmit={updateIncident}>
							<label><span>Incident</span><select bind:value={updateIncidentId} onchange={chooseIncident} required><option value="" disabled>Select incident</option>{#each detail.incidents as incident}<option value={incident.id}>{incident.title}</option>{/each}</select></label>
							<label><span>State</span><select bind:value={updateIncidentStatus}><option value="identified">Identified</option><option value="monitoring">Monitoring</option><option value="resolved">Resolved</option><option value="investigating">Investigating</option></select></label>
							<label><span>Update message</span><textarea bind:value={updateIncidentBody} required rows="3"></textarea></label>
							{#if updateIncidentId}<AffectedComponents components={detail.components} bind:value={updateAffected} />{/if}
							<button disabled={busy}>Publish update</button>
						</form>
					</details>
				{/if}
			</section>

			<section class="card wide" aria-labelledby="notifications-title">
				<div class="section-head">
					<div><p class="eyebrow">Email and webhooks</p><h2 id="notifications-title">Notifications</h2></div>
					{#if notifications && notifications.counts.failed > 0}
						<button type="button" onclick={() => notificationAction(`/pages/${detail?.id}/notifications/retry-failed`, 'Failed notifications queued for retry.', schemas.RetryFailedResult)} disabled={busy}>Retry all failed</button>
					{/if}
				</div>
				{#if notificationsError}
					<p class="message error" role="alert">Notifications could not be loaded: {notificationsError}</p>
				{:else if notifications}
					<dl class="stats">
						<div class:alert={notifications.counts.failed > 0}><dt>Failed</dt><dd>{notifications.counts.failed}</dd></div>
						<div><dt>Pending</dt><dd>{notifications.counts.pending + notifications.counts.sending}</dd></div>
						<div><dt>Sent</dt><dd>{notifications.counts.sent}</dd></div>
						<div><dt>Cancelled</dt><dd>{notifications.counts.cancelled}</dd></div>
						<div><dt>Subscribers</dt><dd>{notifications.subscribers.confirmed}</dd></div>
						<div><dt>Awaiting verification</dt><dd>{notifications.subscribers.pending}</dd></div>
					</dl>
					{#if attentionRows.length === 0}
						<p class="empty">No failed or pending notifications.</p>
					{:else}
						<ul class="records" aria-label="Notifications needing attention">
							{#each attentionRows as row (row.id)}
								<li>
									<div>
										<strong>{notificationKinds[row.kind] ?? row.kind} · {row.state}</strong>
										<small>{row.subscriber_id ? `Subscriber ${row.subscriber_id.slice(0, 8)}` : 'Webhook'} · {row.attempts} {row.attempts === 1 ? 'attempt' : 'attempts'} · updated {new Date(row.updated_at).toLocaleString()}</small>
										{#if row.last_error}<small class="error-text">Last error: {row.last_error}</small>{/if}
									</div>
									<div class="button-row">
										{#if row.state === 'failed'}<button type="button" onclick={() => notificationAction(`/notifications/${row.id}/retry`, 'Notification queued for retry.', schemas.NotificationActionResult)} disabled={busy}>Retry</button>{/if}
										{#if row.state !== 'sending'}<button type="button" class="danger" onclick={() => notificationAction(`/notifications/${row.id}/cancel`, 'Notification cancelled.', schemas.NotificationActionResult)} disabled={busy}>Cancel</button>{/if}
									</div>
								</li>
							{/each}
						</ul>
					{/if}
				{:else}
					<p aria-live="polite">Loading notifications…</p>
				{/if}
			</section>

			<section class="card wide" aria-labelledby="maintenance-admin-title">
				<h2 id="maintenance-admin-title">Scheduled maintenance</h2>
				{#if detail.maintenances.length === 0}
					<p class="empty">No scheduled maintenance for this page.</p>
				{:else}
					<ul class="records">
						{#each detail.maintenances as maintenance}
							<li><div><strong>{maintenance.title}</strong><small>{#if maintenance.rrule}{maintenance.status === 'completed' ? 'ended' : 'active'} series · {maintenance.recurrence ?? maintenance.rrule} · {maintenance.occurrences_recorded ?? 0} recorded{:else}{maintenance.status.replace('_', ' ')} · {new Date(maintenance.scheduled_start).toLocaleString()} – {new Date(maintenance.scheduled_end).toLocaleString()}{/if}</small></div></li>
						{/each}
					</ul>
				{/if}
				<div class="maintenance-grid">
					<details class="nested">
						<summary>{m.maintenance_schedule()}</summary>
						<form onsubmit={createMaintenance}>
							<label><span>{m.maintenance_title()}</span><input bind:value={maintenanceTitle} required maxlength="160" /></label>
							<label><span>{m.maintenance_details()}</span><textarea bind:value={maintenanceBody} rows="3"></textarea></label>
							<div class="form-grid">
								<label><span>{m.maintenance_starts()}</span><input bind:value={maintenanceStart} type="datetime-local" required /></label>
								<label><span>{m.maintenance_ends()}</span><input bind:value={maintenanceEnd} type="datetime-local" required /></label>
							</div>
							<label><span>{m.maintenance_repeats_optional()}</span><input bind:value={maintenanceRrule} placeholder={m.maintenance_rrule_example()} maxlength="80" spellcheck="false" autocomplete="off" /></label>
							<p class="hint">{m.maintenance_rrule_hint()}</p>
							{#if !maintenanceRrule.trim()}
								<label class="check"><input type="checkbox" bind:checked={maintenanceAutoStart} /><span>{m.maintenance_auto_start()}</span></label>
								<label class="check"><input type="checkbox" bind:checked={maintenanceAutoComplete} /><span>{m.maintenance_auto_complete()}</span></label>
							{/if}
							<button disabled={busy}>{m.maintenance_publish()}</button>
						</form>
					</details>
					{#if detail.maintenances.length > 0}
						<details class="nested">
							<summary>{m.maintenance_edit()}</summary>
							<form onsubmit={updateMaintenance}>
								<label><span>{m.maintenance_pick()}</span><select bind:value={editMaintenanceId} onchange={chooseMaintenance} required><option value="" disabled>{m.maintenance_pick_placeholder()}</option>{#each detail.maintenances as maintenance}<option value={maintenance.id}>{maintenance.title}</option>{/each}</select></label>
								<label><span>{m.maintenance_edit_title()}</span><input bind:value={editMaintenanceTitle} required maxlength="160" /></label>
								<label><span>{m.maintenance_details()}</span><textarea bind:value={editMaintenanceBody} rows="3"></textarea></label>
								<div class="form-grid">
									<label><span>{m.maintenance_starts()}</span><input bind:value={editMaintenanceStart} type="datetime-local" required /></label>
									<label><span>{m.maintenance_ends()}</span><input bind:value={editMaintenanceEnd} type="datetime-local" required /></label>
									{#if editMaintenanceRecurring}<label><span>{m.maintenance_state()}</span><select bind:value={editMaintenanceStatus}><option value="scheduled">{m.maintenance_state_active_series()}</option><option value="completed">{m.maintenance_state_ended()}</option></select></label>{:else}<label><span>{m.maintenance_state()}</span><select bind:value={editMaintenanceStatus}><option value="scheduled">{m.maintenance_state_scheduled()}</option><option value="in_progress">{m.maintenance_state_in_progress()}</option><option value="verifying">{m.maintenance_state_verifying()}</option><option value="completed">{m.maintenance_state_completed()}</option></select></label>{/if}
								</div>
								{#if editMaintenanceRecurring}<label><span>{m.maintenance_repeats()}</span><input bind:value={editMaintenanceRrule} required maxlength="80" spellcheck="false" autocomplete="off" /></label>{:else if editMaintenanceId}
									<label class="check"><input type="checkbox" bind:checked={editMaintenanceAutoStart} /><span>{m.maintenance_auto_start()}</span></label>
									<label class="check"><input type="checkbox" bind:checked={editMaintenanceAutoComplete} /><span>{m.maintenance_auto_complete()}</span></label>
								{/if}
								<div class="button-row"><button disabled={busy}>{m.maintenance_save()}</button><button class="danger" type="button" onclick={cancelMaintenance} disabled={busy || !editMaintenanceId}>{m.maintenance_cancel()}</button></div>
							</form>
						</details>
					{/if}
				</div>
			</section>
		</div>
	{/if}
</main>

<style>
	:global(*) { box-sizing: border-box; }
	:global(:root) { font-family: Inter, ui-sans-serif, system-ui, sans-serif; color: #172033; background: #f4f6f9; color-scheme: light dark; }
	:global(body) { margin: 0; min-width: 320px; background: #f4f6f9; }
	:global(button), :global(input), :global(select), :global(textarea) { font: inherit; }
	:global(:focus-visible) { outline: 3px solid #2563eb; outline-offset: 2px; }
	.skip-link { position: fixed; top: .5rem; left: .5rem; transform: translateY(-160%); z-index: 50; background: white; color: #172033; padding: .65rem .85rem; border-radius: .5rem; }
	.skip-link:focus { transform: none; }
	.topbar { min-height: 4.5rem; padding: .85rem clamp(1rem, 4vw, 3rem); background: #172033; color: white; display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
	.topbar h1 { margin: .1rem 0 0; font-size: clamp(1.25rem, 3vw, 1.6rem); }
	.topbar .sign-out { color: inherit; font-weight: 700; background: transparent; padding: .4rem .6rem; text-decoration: underline; }
	.eyebrow { margin: 0; color: #64748b; font-size: .75rem; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
	.topbar .eyebrow { color: #b8c4d6; }
	main { width: min(74rem, 100%); margin: 0 auto; padding: clamp(1rem, 3vw, 2rem); }
	.card { background: white; border: 1px solid #d8dee9; border-radius: .8rem; padding: clamp(1rem, 2vw, 1.4rem); box-shadow: 0 1px 2px rgb(15 23 42 / .05); }
	.page-picker, .section-head { display: flex; align-items: end; justify-content: space-between; gap: 1rem; }
	.page-picker label { min-width: min(24rem, 100%); }
	.workspace-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; margin-top: 1rem; }
	.wide { grid-column: 1 / -1; }
	h2 { margin: .15rem 0 .8rem; font-size: 1.15rem; }
	p { line-height: 1.5; }
	.muted, small, .empty, .hint { color: #526076; }
	.hint { margin: 0; font-size: 0.85rem; }
	.message { border-radius: .65rem; padding: .8rem 1rem; margin-bottom: 1rem; font-weight: 650; }
	.message.error { color: #7f1d1d; background: #fee2e2; border: 1px solid #fca5a5; }
	.message.success { color: #14532d; background: #dcfce7; border: 1px solid #86efac; }
	.create-page { margin-top: 1rem; }
	details > summary { cursor: pointer; font-weight: 750; }
	form { display: grid; gap: .85rem; margin-top: 1rem; }
	.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .85rem; }
	label { display: grid; gap: .35rem; color: #334155; font-weight: 650; font-size: .9rem; }
	input, select, textarea { width: 100%; min-height: 2.7rem; padding: .6rem .7rem; border: 1px solid #a9b4c4; border-radius: .5rem; background: white; color: #172033; }
	textarea { resize: vertical; }
	/* A checkbox row: the whole label is the 44 px target. */
	label.check { grid-template-columns: auto 1fr; align-items: center; gap: .6rem; min-height: 2.75rem; font-weight: 500; cursor: pointer; }
	label.check input { width: 1.15rem; height: 1.15rem; min-height: 0; margin: 0; }
	button, .secondary { display: inline-flex; justify-content: center; align-items: center; width: fit-content; min-height: 2.7rem; padding: .6rem 1rem; border: 0; border-radius: .5rem; background: #1d5fd1; color: white; font-weight: 750; text-decoration: none; cursor: pointer; }
	button:disabled { opacity: .55; cursor: wait; }
	.records { list-style: none; margin: 0; padding: 0; border-block: 1px solid #e2e8f0; }
	.records li { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding: .8rem 0; border-bottom: 1px solid #e2e8f0; }
	.records li:last-child { border: 0; }
	.records .component { flex-wrap: wrap; row-gap: 0; padding-bottom: .2rem; }
	.component > div { flex: 1; min-width: 0; }
	.records strong, .records small { display: block; }
	.records small { margin-top: .2rem; text-transform: capitalize; }
	.compact { min-width: 10rem; }
	.nested { margin-top: 1rem; border-top: 1px solid #e2e8f0; padding-top: 1rem; }
	.maintenance-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
	.button-row { display: flex; flex-wrap: wrap; gap: .75rem; }
	button.danger { background: #b42318; }
	.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)); gap: .75rem; margin: 0 0 1rem; }
	.stats div { border: 1px solid #e2e8f0; border-radius: .6rem; padding: .6rem .8rem; }
	.stats dt { color: #526076; font-size: .8rem; font-weight: 700; }
	.stats dd { margin: .15rem 0 0; font-size: 1.4rem; font-weight: 800; }
	.stats .alert { border-color: #fca5a5; background: #fee2e2; color: #7f1d1d; }
	.stats .alert dt { color: #7f1d1d; }
	.records small.error-text { color: #9f1c12; text-transform: none; overflow-wrap: anywhere; }
	.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
	@media (max-width: 48rem) {
		.workspace-grid, .form-grid, .maintenance-grid { grid-template-columns: 1fr; }
		.page-picker, .section-head { align-items: stretch; flex-direction: column; }
		.page-picker label { min-width: 0; }
	}
	@media (max-width: 23.5rem) {
		main { padding: .75rem; }
		.card { padding: .9rem; }
		.records li { align-items: stretch; flex-direction: column; }
		.compact { min-width: 0; }
	}
	@media (prefers-color-scheme: dark) {
		:global(:root), :global(body) { background: #0d121a; color: #ecf1f8; }
		.card { background: #171d27; border-color: #303846; }
		.eyebrow, .muted, small, .empty, .hint { color: #a8b3c4; }
		label { color: #d4dbe6; }
		input, select, textarea { background: #101620; color: #ecf1f8; border-color: #5f6b7d; }
		.records, .records li, .nested, .stats div { border-color: #303846; }
		.stats dt { color: #a8b3c4; }
		.stats .alert { background: #3b1014; border-color: #7f1d1d; color: #fecaca; }
		.stats .alert dt { color: #fecaca; }
		.records small.error-text { color: #fca5a5; }
		.secondary, button { background: #4b82e6; color: #07101f; }
	}
</style>
