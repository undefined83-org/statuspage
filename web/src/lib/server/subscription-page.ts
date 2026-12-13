import { error, redirect } from '@sveltejs/kit';
import { database } from './db';
import { subscriptionData } from './subscribe';
import {HttpError} from './http';
import { root_slug, page_path } from './root';
export async function loadSubscriptionPage(url: URL, routeSlug?: string) {
    const slug = routeSlug ?? url.searchParams.get('page') ?? root_slug();
    // Dark until mail is real: the form exists only with the flag on. A manage
    // link (?manage=) already proves a subscription, so it keeps working.
    if (!slug || (process.env.STATUS_PAGE_PUBLIC_SUBSCRIBE !== '1' && !url.searchParams.has('manage')))
        error(404);
    if (url.searchParams.has('done'))
        redirect(303, page_path(slug) || '/');
    let data;
    try {data=await subscriptionData(database(),slug);}catch(e){if(e instanceof HttpError && e.status===404)error(404);throw e;}
    return { ...data, state: url.searchParams.has('manage') ? 'access' : url.searchParams.get('mode') ?? 'form', type: url.searchParams.get('type') ?? 'page', ids: url.searchParams.getAll('component_ids'), email: url.searchParams.get('email') ?? '', incidentId: url.searchParams.get('incident_id') ?? '' };
}
