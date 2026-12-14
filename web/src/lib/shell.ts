/**
 * What the shared header and footer need on every public screen. `base` is the
 * page's path prefix ("" for the page served at the bare host); `home` is the
 * link to its front page. `subscribe` is true only once email delivery is
 * configured for real (STATUS_PAGE_PUBLIC_SUBSCRIBE=1): a form that says
 * "check your inbox" while mail goes nowhere would be a false promise.
 */
export type Shell = {
  subscriptions?: import('./subscriptions').SubscriptionContext;
  reportUrl?: string;
  slug: string;
  name: string;
  brand: string;
  dark: boolean | null;
  base: string;
  home: string;
  subscribe: boolean;
};
