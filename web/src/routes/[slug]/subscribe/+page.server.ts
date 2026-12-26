import { loadSubscriptionPage } from '$lib/server/subscription-page';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = ({ url, params }) => loadSubscriptionPage(url, params.slug);
