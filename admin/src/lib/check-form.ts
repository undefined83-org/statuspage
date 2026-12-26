import { schemas, type Source } from '$lib/api';

export type Kind = Source['kind'];
export const kinds = schemas.SOURCE_KIND;
export const intervals = [30, 60, 300, 900, 3600];

export interface CheckForm {
	kind: Kind;
	/** A web address for http, otherwise a host name. */
	address: string;
	port: number | null;
	interval: number;
}

export const emptyForm = (): CheckForm => ({ kind: 'http', address: '', port: null, interval: 60 });

/** The stored config as an object; anything else a script stored reads as empty. */
export function configOf(source: Source): Record<string, unknown> {
	const config = source.config;
	return config !== null && typeof config === 'object' && !Array.isArray(config) ? { ...config } : {};
}

export function formOf(source: Source): CheckForm {
	const config = configOf(source);
	const address = source.kind === 'http' ? config.url : config.host;
	return {
		kind: source.kind,
		address: typeof address === 'string' ? address : '',
		port: typeof config.port === 'number' ? config.port : null,
		interval: source.interval_seconds
	};
}

/** Settings the form does not show (an assertion, a name server) are kept. */
export function configFrom(form: CheckForm, previous: Record<string, unknown> = {}): Record<string, unknown> {
	const { port: _port, ...rest } = previous;
	const address = form.address.trim();
	if (form.kind === 'http') return { ...previous, url: address };
	if (form.kind === 'dns') return { ...previous, host: address };
	return { ...rest, host: address, ...(form.port === null ? {} : { port: form.port }) };
}

export function targetOf(source: Source): string {
	const { address, port } = formOf(source);
	return port === null ? address : `${address}:${port}`;
}
