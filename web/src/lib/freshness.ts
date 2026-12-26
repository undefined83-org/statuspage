import type { FreshnessView } from './contract/contract';

/**
 * The freshness sentence, ported branch-for-branch from `_banner.html`.
 *
 * FOUR MUTUALLY EXCLUSIVE BRANCHES, AND THE ORDER IS LOAD-BEARING. The first two
 * are guarded on `data_current_through` being non-null, so a `current` verdict
 * that cannot name a timestamp falls THROUGH to the incomplete sentence, or to
 * the empty-page one. That guard is status-page#10's "never invent a timestamp"
 * rule in mechanical form — the render clock is not the data's age — and it is
 * the part of this a port drops by writing `if (state === 'current')` and
 * interpolating a null.
 *
 * `state` is the SERVER's verdict and is never derived here. `active`,
 * `unobserved` and `incomplete` feed the SENTENCE only. Recomputing the verdict
 * client-side is what `render.rs` means by "no surface can reach a different
 * conclusion from the same data".
 */
export function freshnessSentence(f: FreshnessView): string {
  const components = `monitored component${f.active === 1 ? '' : 's'}`;

  if (f.state === 'current' && f.data_current_through !== null) {
    return `All ${f.active} ${components} observed as of ${f.data_current_through}.`;
  }
  if (f.state === 'stale' && f.data_current_through !== null) {
    return `Some checks are overdue. Oldest observation ${f.data_current_through}.`;
  }
  if (f.incomplete) {
    // `has` agrees with unobserved === 1, NOT with `active` — the two counts
    // pluralise different words in the same sentence.
    return `Observations are incomplete — ${f.unobserved} of ${f.active} ${components} ha${f.unobserved === 1 ? 's' : 've'} not been observed yet.`;
  }
  return 'No monitored components on this page yet.';
}
