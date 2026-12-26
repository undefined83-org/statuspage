// The admin app's API client. Every type here comes from the server's
// contract (web/src/lib/contract, status-page#66), and every response is
// parsed with its schema, so a field the server renames fails at once with a
// clear error instead of rendering `undefined`.
import type { z } from 'zod';
import * as s from '$contract/schemas';
import { m } from '$lib/paraglide/messages.js';

export type PageSummary = z.output<typeof s.PageSummary>;
export type ComponentSummary = z.output<typeof s.ComponentSummary>;
export type IncidentSummary = z.output<typeof s.IncidentSummary>;
export type MaintenanceSummary = z.output<typeof s.MaintenanceSummary>;
export type IncidentTemplate = z.output<typeof s.IncidentTemplate>;
export type Source = z.output<typeof s.SourceSummary>;
export type PageDetail = z.output<typeof s.PageDetail>;
export type NotificationRow = z.output<typeof s.NotificationRow>;
export type NotificationState = NotificationRow['state'];
export type NotificationsView = z.output<typeof s.NotificationsView>;
export { s as schemas };

export class ApiError extends Error {
	constructor(
		public status: number,
		message: string
	) {
		super(message);
	}
}

/** A JSON request body, typed by the route's request schema. */
export function send<S extends z.ZodType>(_schema: S, value: z.input<S>): string {
	return JSON.stringify(value);
}

const REQUEST_TIMEOUT_MS = 30_000;

function requestSignal(signal?: AbortSignal | null): AbortSignal {
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function request(path: string, init: RequestInit): Promise<Response> {
	const headers = new Headers(init.headers);
	if (init.body != null) headers.set('content-type', 'application/json');
	const response = await fetch(`/api/v1${path}`, {
		...init,
		headers,
		credentials: 'same-origin',
		signal: requestSignal(init.signal)
	});
	if (!response.ok) {
		const message = (await response.text()).trim() || `Request failed (${response.status})`;
		throw new ApiError(response.status, message);
	}
	return response;
}

/** Calls a route that answers JSON and parses the answer with `schema`. */
export async function api<S extends z.ZodType>(
	path: string,
	schema: S,
	init: RequestInit = {}
): Promise<z.output<S>> {
	const response = await request(path, init);
	const parsed = schema.safeParse(await response.json());
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new Error(
			m.api_unexpected_answer({ path, field: issue?.path.join('.') || 'body', problem: issue?.message ?? '' })
		);
	}
	return parsed.data;
}

/** Calls a route that answers 204 No Content. */
export async function apiNoContent(path: string, init: RequestInit = {}): Promise<void> {
	await request(path, init);
}

/** Revokes the admin session with a same-origin POST to /auth/logout. */
export async function signOutSession(): Promise<void> {
	const response = await fetch('/auth/logout', {
		method: 'POST',
		credentials: 'same-origin',
		signal: requestSignal()
	});
	if (!response.ok) {
		const message = (await response.text()).trim() || `Request failed (${response.status})`;
		throw new ApiError(response.status, message);
	}
}

export function errorMessage(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.status === 401) return m.api_session_expired();
		if (error.status === 403) return m.api_not_authorized();
		if (error.status >= 500) return m.api_server_error();
		return error.message;
	}
	return error instanceof Error ? error.message : m.api_unexpected_error();
}
