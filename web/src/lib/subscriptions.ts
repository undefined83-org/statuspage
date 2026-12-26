export { forecast } from '@status-page/core/forecast';
export type { ForecastEvent } from '@status-page/core/subscriptions';
export type SubscriptionGroup = {
    id: string;
    name: string;
    components: {
        id: string;
        name: string;
        status?: string;
        status_label?: string;
    }[];
};
export type SubscriptionContext = {
    groups: SubscriptionGroup[];
    events: import('@status-page/core/subscriptions').ForecastEvent[];
    incidents: {
        id: string;
        title: string;
        component_ids: string[];
    }[];
};
