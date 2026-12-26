import { expect, test, type Page, type Route } from '@playwright/test';
import { require_same_origin } from '../../../web/src/lib/server/csrf';
import { operationFor } from '../../../web/src/lib/contract/operations';

const pageSummary = { id: '10000000-0000-4000-8000-000000000001', slug: 'platform', name: 'Platform' };
const pageDetail = {
	...pageSummary,
	components: [
		{
			id: '20000000-0000-4000-8000-000000000001',
			name: 'API',
			description: 'Public API',
			group: 'Core',
			status: 'operational',
			status_override: null,
			public: true
		}
	],
	incidents: [
		{
			id: '30000000-0000-4000-8000-000000000001',
			title: 'Elevated latency',
			status: 'investigating',
			impact: 'minor',
			component_ids: ['20000000-0000-4000-8000-000000000001']
		}
	],
	maintenances: [
		{
			id: '40000000-0000-4000-8000-000000000001',
			title: 'Database upgrade',
			body: 'Brief read-only window.',
			status: 'scheduled',
			scheduled_start: '2099-07-10T02:00:00Z',
			scheduled_end: '2099-07-10T03:00:00Z',
			component_ids: [],
			rrule: null,
			auto_start: true,
			auto_complete: false,
			public: true,
			occurrences_recorded: 0,
			recurrence: null
		},
		{
			id: '40000000-0000-4000-8000-000000000002',
			title: 'Nightly backup',
			body: null,
			status: 'scheduled',
			scheduled_start: '2026-04-27T02:00:00Z',
			scheduled_end: '2026-04-27T02:45:00Z',
			component_ids: ['20000000-0000-4000-8000-000000000001'],
			rrule: 'FREQ=DAILY',
			auto_start: false,
			auto_complete: false,
			public: true,
			recurrence: 'Daily at 02:00 UTC for 45 min',
			occurrences_recorded: 158
		}
	]
};

const source = {
	id: '80000000-0000-4000-8000-000000000001',
	component_id: '20000000-0000-4000-8000-000000000001',
	kind: 'http',
	config: { url: 'https://api.example.com/health', body_contains: 'ok' },
	interval_seconds: 60,
	timeout_ms: 5000,
	enabled: true,
	last_check: { status: 'major_outage', latency_ms: null, observed_at: '2099-07-10T02:00:00Z', detail: { http_status: 503, expect_status: null, expect_status_in: null, reason: 'status assertion failed' } }
};

const incidentTemplates = [
	{
		id: '50000000-0000-4000-8000-000000000001',
		page_id: '10000000-0000-4000-8000-000000000001',
		name: 'API outage',
		title: 'API unavailable',
		body: 'We are investigating errors on the API.',
		status: 'identified',
		impact: 'major',
		component_ids: [],
		components: { '20000000-0000-4000-8000-000000000001': 'major_outage', '20000000-0000-4000-8000-0000000000ff': 'degraded' },
		created_at: '2099-07-01T00:00:00.000Z',
		updated_at: '2099-07-01T00:00:00.000Z'
	}
];

const notificationsView = {
	counts: { pending: 1, sending: 0, sent: 12, failed: 1, cancelled: 0 },
	subscribers: { pending: 2, confirmed: 9, unsubscribed: 1 },
	rows: [
		{
			id: '60000000-0000-4000-8000-000000000001',
			channel: 'email',
			subscriber_id: '6f1c2d3e-0000-4000-8000-000000000001',
			kind: 'incident_created',
			event_id: '30000000-0000-4000-8000-000000000001',
			state: 'failed',
			attempts: 5,
			last_error: '451 4.7.1 <[address]>: greylisted, try again later',
			created_at: '2099-07-10T02:00:00Z',
			updated_at: '2099-07-10T02:30:00Z',
			next_attempt_at: null,
			sent_at: null,
			cancelled_by: null
		},
		{
			id: '60000000-0000-4000-8000-000000000002',
			channel: 'webhook',
			subscriber_id: null,
			kind: 'incident_updated',
			event_id: '30000000-0000-4000-8000-000000000001',
			state: 'pending',
			attempts: 1,
			last_error: null,
			created_at: '2099-07-10T02:00:00Z',
			updated_at: '2099-07-10T02:01:00Z',
			next_attempt_at: '2099-07-10T02:02:00Z',
			sent_at: null,
			cancelled_by: null
		}
	]
};

async function json(route: Route, body: unknown, status = 200) {
	await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const createdId = '70000000-0000-4000-8000-000000000001';
/** Bodies the server would reject (status-page#66): each test must end with none. */
let contractErrors: string[] = [];
test.beforeEach(() => {
	contractErrors = [];
});
test.afterEach(() => {
	expect(contractErrors).toEqual([]);
});

/**
 * Answers a write the way the server does: the body must pass the route's
 * request schema, and the reply has the route's success status and shape.
 */
async function answerWrite(route: Route) {
	const request = route.request();
	const path = new URL(request.url()).pathname.slice('/api/v1'.length);
	const op = operationFor(request.method(), path);
	if (!op) return route.fulfill({ status: 404, body: 'not found' });
	if (op.request) {
		const parsed = op.request.safeParse(request.postDataJSON());
		if (!parsed.success) {
			const problem = `${op.id}: ${JSON.stringify(parsed.error.issues[0])}`;
			contractErrors.push(problem);
			return route.fulfill({ status: 422, body: problem });
		}
	}
	if (op.status === 204) return route.fulfill({ status: 204 });
	const replies: Record<string, unknown> = {
		updateSource: source,
		setComponentStatus: { status: 'operational' },
		retryFailedNotifications: { retried: 1 },
		retryNotification: { id: path.split('/')[2], state: 'pending' },
		cancelNotification: { id: path.split('/')[2], state: 'cancelled' }
	};
	return json(route, replies[op.id] ?? { id: createdId }, op.status);
}

async function mockWorkspace(page: Page) {
	await page.route('**/api/v1/**', async (route) => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() === 'GET' && path === '/api/v1/pages') return json(route, [pageSummary]);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001') return json(route, pageDetail);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001/notifications') return json(route, notificationsView);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001/incident-templates') return json(route, incidentTemplates);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001/sources') return json(route, [source]);
		if (request.method() !== 'GET') return answerWrite(route);
		return route.fulfill({ status: 404, body: 'not found' });
	});
}

for (const width of [320, 375, 768, 1280]) {
	for (const colorScheme of ['light', 'dark'] as const) {
		test(`workspace fits ${width}px in ${colorScheme} mode`, async ({ page }, testInfo) => {
			await mockWorkspace(page);
			await page.setViewportSize({ width, height: 900 });
			await page.emulateMedia({ colorScheme });
			await page.goto('./');
			await expect(page.getByRole('heading', { name: 'Status page admin' })).toBeVisible();
			await expect(page.getByRole('heading', { name: 'Components' })).toBeVisible();
			await expect(page.getByRole('heading', { name: 'Incidents' })).toBeVisible();
			const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
			expect(overflow).toBeLessThanOrEqual(0);
			await testInfo.attach(`admin-${width}-${colorScheme}`, {
				body: await page.screenshot({ fullPage: true }),
				contentType: 'image/png'
			});
		});
	}
}

test('keyboard entry, validation, and success feedback are explicit', async ({ page }) => {
	await mockWorkspace(page);
	await page.goto('./');
	const skipLink = page.getByRole('link', { name: 'Skip to workspace' });
	await skipLink.focus();
	await expect(skipLink).toBeFocused();
	await page.keyboard.press('Enter');
	await expect(page).toHaveURL(/#workspace$/);

	const incidents = page.getByRole('region', { name: 'Incidents' });
	await incidents.getByText('Create incident', { exact: true }).click();
	await incidents.getByRole('button', { name: 'Publish incident' }).click();
	await expect(incidents.getByLabel('Title')).toHaveJSProperty('validity.valueMissing', true);

	await incidents.getByLabel('Title').fill('API unavailable');
	await incidents.getByLabel('Initial update').fill('Investigating the outage.');
	await incidents.getByRole('button', { name: 'Publish incident' }).click();
	await expect(page.getByRole('status')).toContainText('Incident created and published.');
});

for (const [status, message] of [
	[401, 'session expired'],
	[403, 'not authorized'],
	[500, 'could not complete']
] as const) {
	test(`renders the ${status} state`, async ({ page }) => {
		await page.route('**/api/v1/pages', (route) => route.fulfill({ status, body: 'failed' }));
		await page.goto('./');
		await expect(page.getByRole('alert')).toContainText(message);
	});
}

test('empty state remains actionable', async ({ page }) => {
	await page.route('**/api/v1/pages', (route) => json(route, []));
	await page.goto('./');
	await expect(page.getByText('No status pages yet.')).toBeVisible();
	await expect(page.getByText('Create a status page')).toBeVisible();
});

test('scheduled maintenance can be updated and cancelled without a CLI', async ({ page }) => {
	await mockWorkspace(page);
	await page.goto('./');
	const maintenance = page.locator('section[aria-labelledby="maintenance-admin-title"]');
	await maintenance.locator('summary').filter({ hasText: 'Update or cancel maintenance' }).click();
	await maintenance.locator('select').first().selectOption('40000000-0000-4000-8000-000000000001');
	await expect(maintenance.getByLabel('Maintenance title')).toHaveValue('Database upgrade');
	await maintenance.locator('select').nth(1).selectOption('in_progress');
	await maintenance.getByRole('button', { name: 'Save maintenance' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance updated.');
	await maintenance.getByRole('button', { name: 'Cancel maintenance' }).click();
	await expect(page.getByRole('status')).toContainText('cancelled and removed');
});

test('a recurring maintenance is created, shown and ended with its rule', async ({ page }) => {
	const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
	await mockWorkspace(page);
	page.on('request', (request) => {
		if (['POST', 'PATCH'].includes(request.method()) && request.url().includes('maintenances')) {
			sent.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON() });
		}
	});
	await page.goto('./');
	const maintenance = page.locator('section[aria-labelledby="maintenance-admin-title"]');
	await expect(maintenance.getByText('active series · Daily at 02:00 UTC for 45 min · 158 recorded')).toBeVisible();

	await maintenance.locator('summary').filter({ hasText: 'Schedule maintenance' }).click();
	await maintenance.getByLabel('Title').first().fill('Weekly registry cleanup');
	await maintenance.getByLabel('Starts').first().fill('2099-07-12T03:30');
	await maintenance.getByLabel('Ends').first().fill('2099-07-12T04:00');
	await maintenance.getByLabel('Repeats (optional)').fill('FREQ=WEEKLY;BYDAY=SU');
	await maintenance.getByRole('button', { name: 'Publish schedule' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance published.');

	await maintenance.locator('summary').filter({ hasText: 'Update or cancel maintenance' }).click();
	await maintenance.locator('select').first().selectOption('40000000-0000-4000-8000-000000000002');
	await expect(maintenance.getByLabel('Repeats', { exact: true })).toHaveValue('FREQ=DAILY');
	await maintenance.locator('select').nth(1).selectOption({ label: 'Ended' });
	await maintenance.getByRole('button', { name: 'Save maintenance' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance updated.');

	expect(sent.map((r) => [r.method, r.path, r.body.rrule, r.body.status])).toEqual([
		['POST', '/api/v1/pages/10000000-0000-4000-8000-000000000001/maintenances', 'FREQ=WEEKLY;BYDAY=SU', 'scheduled'],
		['PATCH', '/api/v1/maintenances/40000000-0000-4000-8000-000000000002', 'FREQ=DAILY', 'completed']
	]);
});

test('checks are listed, added, changed and stopped on screen', async ({ page }) => {
	const sent: [string, string, unknown][] = [];
	await mockWorkspace(page);
	page.on('request', (request) => {
		if (request.method() !== 'GET') sent.push([request.method(), new URL(request.url()).pathname, request.postDataJSON()]);
	});
	await page.goto('./');
	const components = page.getByRole('region', { name: 'Components' });
	await components.getByText('1 check').click();
	await expect(components.getByText('https://api.example.com/health')).toBeVisible();
	await expect(components.getByText('Website or API · every 1 minute')).toBeVisible();
	await expect(components.getByText(/^Failed at .*: HTTP status 503$/)).toBeVisible();

	// The part of the config the form does not show is kept.
	await components.getByRole('button', { name: 'Edit' }).click();
	const edit = components.getByRole('form', { name: 'Edit' });
	await edit.getByLabel('Address').fill('https://api.example.com/ready');
	await edit.getByLabel('Check every').selectOption({ label: '5 minutes' });
	await edit.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status')).toContainText('Check saved.');
	await components.getByRole('button', { name: 'Stop' }).click();
	await expect(page.getByRole('status')).toContainText('Its history is kept.');

	await components.getByRole('button', { name: 'Add check' }).click();
	const add = components.getByRole('form', { name: 'Add check' });
	await add.getByLabel('What to check').selectOption({ label: 'Port' });
	await add.getByLabel('Host').fill('db.example.com');
	await add.getByRole('button', { name: 'Add check' }).click();
	await expect(add.getByLabel('Port', { exact: true })).toHaveJSProperty('validity.valueMissing', true);
	await add.getByLabel('Port', { exact: true }).fill('5432');
	await add.getByRole('button', { name: 'Add check' }).click();
	await expect(page.getByRole('status')).toContainText('Check added.');
	await expect(add).toBeHidden();
	expect(sent).toEqual([
		['PATCH', `/api/v1/sources/${source.id}`, { config: { url: 'https://api.example.com/ready', body_contains: 'ok' }, interval_seconds: 300 }],
		['PATCH', `/api/v1/sources/${source.id}`, { enabled: false }],
		['POST', `/api/v1/components/${source.component_id}/sources`, { kind: 'tcp', config: { host: 'db.example.com', port: 5432 }, interval_seconds: 60 }]
	]);
});

test('an account that may not see checks gets no checks list and no error', async ({ page }) => {
	await mockWorkspace(page);
	await page.route('**/api/v1/pages/*/sources', (route) => route.fulfill({ status: 403, body: '' }));
	await page.goto('./');
	await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Failed', { exact: true })).toBeVisible();
	await expect(page.getByText('1 check')).toHaveCount(0);
	await expect(page.getByRole('alert')).toHaveCount(0);
});

test('failed subscriber notifications are visible and can be retried or cancelled', async ({ page }) => {
	const posted: string[] = [];
	await mockWorkspace(page);
	page.on('request', (request) => {
		if (request.method() === 'POST') posted.push(new URL(request.url()).pathname);
	});
	await page.goto('./');
	const card = page.getByRole('region', { name: 'Notifications' });
	await expect(card.getByText('Failed', { exact: true })).toBeVisible();
	await expect(card.locator('.stats .alert dd')).toHaveText('1');
	await expect(card.getByText('Last error: 451 4.7.1 <[address]>: greylisted')).toBeVisible();
	await expect(card).not.toContainText('@');
	await expect(card.getByText('Webhook · 1 attempt')).toBeVisible();

	await card.getByRole('button', { name: 'Retry', exact: true }).click();
	await expect(page.getByRole('status')).toContainText('Notification queued for retry.');
	await card.getByRole('button', { name: 'Cancel' }).first().click();
	await expect(page.getByRole('status')).toContainText('Notification cancelled.');
	await card.getByRole('button', { name: 'Retry all failed' }).click();
	await expect(page.getByRole('status')).toContainText('Failed notifications queued for retry.');
	expect(posted).toEqual([
		'/api/v1/notifications/60000000-0000-4000-8000-000000000001/retry',
		'/api/v1/notifications/60000000-0000-4000-8000-000000000001/cancel',
		'/api/v1/pages/10000000-0000-4000-8000-000000000001/notifications/retry-failed'
	]);
});

test('a notifications outage does not hide the workspace', async ({ page }) => {
	await page.route('**/api/v1/**', async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path === '/api/v1/pages') return json(route, [pageSummary]);
		if (path === '/api/v1/pages/10000000-0000-4000-8000-000000000001') return json(route, pageDetail);
		return route.fulfill({ status: 500, body: 'failed' });
	});
	await page.goto('./');
	await expect(page.getByRole('heading', { name: 'Incidents' })).toBeVisible();
	const card = page.getByRole('region', { name: 'Notifications' });
	await expect(card.getByRole('alert')).toContainText('could not be loaded');
});

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
	test(`admin api helper sends a same-origin ${method} accepted by the cookie guard`, async ({ page, context }) => {
		await mockWorkspace(page);
		await page.goto('./');
		const origin = new URL(page.url()).origin;
		await context.addCookies([{ name: 'session-probe', value: 'test', url: origin }]);
		const captured = page.waitForRequest(request => request.url().endsWith('/api/v1/origin-probe'));
		await page.route('**/api/v1/origin-probe', route => route.fulfill({ status: 204 }));
		await page.evaluate(async (method) => {
			const modulePath = '/admin/src/lib/api.ts';
			const { apiNoContent } = await import(/* @vite-ignore */ modulePath);
			await apiNoContent('/origin-probe', { method, body: '{}' });
		}, method);
		const request = await captured;
		const headers = await request.allHeaders();
		expect(headers.origin).toBe(origin);
		expect(headers.cookie).toContain('session-probe=test');
		const previous = process.env.STATUS_PAGE_OIDC_REDIRECT_URI;
		try {
			process.env.STATUS_PAGE_OIDC_REDIRECT_URI = origin + '/auth/callback';
			expect(() => require_same_origin(new Request(request.url(), { method, headers }))).not.toThrow();
		} finally {
			if (previous === undefined) delete process.env.STATUS_PAGE_OIDC_REDIRECT_URI;
			else process.env.STATUS_PAGE_OIDC_REDIRECT_URI = previous;
		}
	});
}

test('an incident names several components and sets their statuses (status-page#32)', async ({ page }) => {
	const detail = {
		...pageDetail,
		components: [
			...pageDetail.components,
			{ id: '20000000-0000-4000-8000-000000000002', name: 'Web', description: null, group: 'Core', status: 'operational', status_override: null, public: true }
		]
	};
	const sent: { path: string; body: unknown }[] = [];
	await page.route('**/api/v1/**', async (route) => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() === 'GET' && path === '/api/v1/pages') return json(route, [pageSummary]);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001') return json(route, detail);
		if (request.method() === 'GET') return json(route, notificationsView);
		sent.push({ path, body: request.postDataJSON() });
		return answerWrite(route);
	});
	await page.goto('./');
	const incidents = page.getByRole('region', { name: 'Incidents' });
	await incidents.getByText('Create incident', { exact: true }).click();
	const create = incidents.locator('form').first();
	await create.getByLabel('Title').fill('API unavailable');
	await create.getByLabel('Initial update').fill('Investigating.');
	await create.getByRole('checkbox', { name: 'API' }).check();
	await create.getByRole('checkbox', { name: 'Web' }).check();
	await create.getByLabel('Status of API').selectOption('major_outage');
	await create.getByRole('button', { name: 'Publish incident' }).click();
	await expect(page.getByRole('status')).toContainText('Incident created and published.');
	expect(sent[0]).toEqual({
		path: '/api/v1/pages/10000000-0000-4000-8000-000000000001/incidents',
		body: expect.objectContaining({
			component_ids: ['20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'],
			components: { '20000000-0000-4000-8000-000000000001': 'major_outage' }
		})
	});

	await incidents.getByText('Update or resolve incident', { exact: true }).click();
	const update = incidents.locator('form').nth(1);
	await update.getByLabel('Incident').selectOption('30000000-0000-4000-8000-000000000001');
	await expect(update.getByRole('checkbox', { name: 'API' })).toBeChecked();
	await expect(update.getByRole('checkbox', { name: 'Web' })).not.toBeChecked();
	await update.getByLabel('Status of API').selectOption('operational');
	await update.getByLabel('Update message').fill('Recovered.');
	await update.getByRole('button', { name: 'Publish update' }).click();
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1]).toEqual({
		path: '/api/v1/incidents/30000000-0000-4000-8000-000000000001/updates',
		body: expect.objectContaining({ components: { '20000000-0000-4000-8000-000000000001': 'operational' } })
	});
	// The selection was left as loaded, so the links are not resent.
	expect(sent[1].body).not.toHaveProperty('component_ids');
	await update.getByRole('checkbox', { name: 'Web' }).check();
	await update.getByLabel('Update message').fill('Web affected too.');
	await update.getByRole('button', { name: 'Publish update' }).click();
	await expect.poll(() => sent.length).toBe(3);
	expect(sent[2].body).toMatchObject({ component_ids: ['20000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002'] });
});

test('switching pages drops component selections from the other page', async ({ page }) => {
	const second = { id: '10000000-0000-4000-8000-000000000002', slug: 'edge', name: 'Edge' };
	const sent: unknown[] = [];
	await page.route('**/api/v1/**', async (route) => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (request.method() === 'GET' && path === '/api/v1/pages') return json(route, [pageSummary, second]);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000001') return json(route, pageDetail);
		if (request.method() === 'GET' && path === '/api/v1/pages/10000000-0000-4000-8000-000000000002')
			return json(route, { ...second, components: [{ id: '20000000-0000-4000-8000-000000000e01', name: 'CDN', description: null, group: null, status: 'operational', status_override: null, public: true }], incidents: [], maintenances: [] });
		if (request.method() === 'GET') return json(route, notificationsView);
		sent.push(request.postDataJSON());
		return answerWrite(route);
	});
	await page.goto('./');
	const incidents = page.getByRole('region', { name: 'Incidents' });
	await incidents.getByText('Create incident', { exact: true }).click();
	await incidents.getByRole('checkbox', { name: 'API' }).check();
	await page.getByLabel('Choose page').selectOption('10000000-0000-4000-8000-000000000002');
	await expect(incidents.getByRole('checkbox', { name: 'CDN' })).toBeVisible();
	await incidents.getByLabel('Title').fill('CDN errors');
	await incidents.getByLabel('Initial update').fill('Investigating.');
	await incidents.getByRole('button', { name: 'Publish incident' }).click();
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0]).toMatchObject({ component_ids: [], components: {} });
});

test('a template fills the incident form, and every field stays editable (status-page#32)', async ({ page }) => {
	const sent: Record<string, unknown>[] = [];
	await mockWorkspace(page);
	page.on('request', (request) => {
		if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v1/pages/10000000-0000-4000-8000-000000000001/incidents') sent.push(request.postDataJSON());
	});
	await page.goto('./');
	await page.locator('summary').filter({ hasText: 'Create incident' }).click();
	await page.getByLabel('Template').selectOption({ label: 'API outage' });
	await expect(page.getByLabel('Title', { exact: true }).first()).toHaveValue('API unavailable');
	await expect(page.getByLabel('Impact')).toHaveValue('major');
	await page.getByLabel('Initial update').fill('Errors on every API call since 02:10 UTC.');
	await page.getByRole('button', { name: 'Publish incident' }).click();
	await expect(page.getByRole('status')).toContainText('Incident created and published.');
	// A component the page no longer has is dropped; the template's status and impact are kept.
	expect(sent).toEqual([{
		title: 'API unavailable',
		body: 'Errors on every API call since 02:10 UTC.',
		impact: 'major',
		status: 'identified',
		component_ids: ['20000000-0000-4000-8000-000000000001'],
		components: { '20000000-0000-4000-8000-000000000001': 'major_outage' }
	}]);
	await expect(page.getByLabel('Template')).toHaveValue('');
});

test('a one-off maintenance sends its automatic start and completion; a series does not (status-page#32)', async ({ page }) => {
	const sent: { method: string; body: Record<string, unknown> }[] = [];
	await mockWorkspace(page);
	page.on('request', (request) => {
		if (['POST', 'PATCH'].includes(request.method()) && request.url().includes('maintenances')) {
			sent.push({ method: request.method(), body: request.postDataJSON() });
		}
	});
	await page.goto('./');
	const maintenance = page.locator('section[aria-labelledby="maintenance-admin-title"]');
	await maintenance.locator('summary').filter({ hasText: 'Schedule maintenance' }).click();
	const autoStart = maintenance.getByLabel('Start automatically at the start time');
	const autoComplete = maintenance.getByLabel('Complete automatically at the end time');
	await expect(autoStart).toBeChecked();
	await expect(autoComplete).toBeChecked();
	await autoComplete.uncheck();
	await maintenance.getByLabel('Title').first().fill('Certificate rotation');
	await maintenance.getByLabel('Starts').first().fill('2099-07-12T03:30');
	await maintenance.getByLabel('Ends').first().fill('2099-07-12T04:00');
	await maintenance.getByRole('button', { name: 'Publish schedule' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance published.');

	await maintenance.getByLabel('Repeats (optional)').fill('FREQ=DAILY');
	await expect(autoStart).toHaveCount(0);

	await maintenance.locator('summary').filter({ hasText: 'Update or cancel maintenance' }).click();
	await maintenance.locator('select').first().selectOption('40000000-0000-4000-8000-000000000001');
	const editStart = maintenance.getByLabel('Start automatically at the start time');
	const editComplete = maintenance.getByLabel('Complete automatically at the end time');
	await expect(editStart).toBeChecked();
	await expect(editComplete).not.toBeChecked();
	await editComplete.check();
	await maintenance.getByRole('button', { name: 'Save maintenance' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance updated.');

	await maintenance.locator('select').first().selectOption('40000000-0000-4000-8000-000000000002');
	await expect(editStart).toHaveCount(0);
	await maintenance.getByRole('button', { name: 'Save maintenance' }).click();
	await expect(page.getByRole('status')).toContainText('Scheduled maintenance updated.');

	expect(sent.map((r) => [r.method, r.body.auto_start, r.body.auto_complete])).toEqual([
		['POST', true, false],
		['PATCH', true, true],
		['PATCH', undefined, undefined]
	]);
});

test('sign out sends POST /auth/logout instead of GET', async ({ page }) => {
	const methods: string[] = [];
	await mockWorkspace(page);
	await page.route('**/auth/logout', async (route) => {
		methods.push(route.request().method());
		await route.fulfill({ status: 204 });
	});
	await page.route((url) => url.pathname === '/', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }));
	await page.goto('./');
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect.poll(() => methods).toEqual(['POST']);
});
