import { loadSubscriptionPage } from '$lib/server/subscription-page';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = ({ url }) => loadSubscriptionPage(url);
