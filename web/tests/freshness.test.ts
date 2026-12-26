import { describe, expect, it } from 'vitest';
import { freshnessSentence } from '../src/lib/freshness';
import type { FreshnessView } from '../src/lib/contract/contract';

const f = (over: Partial<FreshnessView>): FreshnessView => ({
  state: 'current', data_current_through: '2 minutes ago',
  incomplete: false, unobserved: 0, active: 4, ...over,
});

describe('the freshness sentence (_banner.html, ported branch for branch)', () => {
  it('current with a timestamp names how many were observed and when', () => {
    expect(freshnessSentence(f({}))).toBe(
      'All 4 monitored components observed as of 2 minutes ago.');
  });

  it('stale with a timestamp names the OLDEST observation, not the newest', () => {
    expect(freshnessSentence(f({ state: 'stale', data_current_through: '3 hours ago' }))).toBe(
      'Some checks are overdue. Oldest observation 3 hours ago.');
  });

  it('THE GUARD — `current` with a NULL timestamp falls through, it does not interpolate null', () => {
    // status-page#10: the render clock is not the data's age. A verdict that
    // cannot name a number must not produce a sentence containing one. The
    // natural port — `if (state === 'current') return \`...as of ${ts}\`` — emits
    // "observed as of null", which is worse than saying nothing because it reads
    // like a timestamp.
    const sentence = freshnessSentence(
      f({ state: 'current', data_current_through: null, incomplete: true, unobserved: 1 }));

    expect(sentence).not.toContain('null');
    expect(sentence).not.toContain('as of');
    expect(sentence).toBe(
      'Observations are incomplete — 1 of 4 monitored components has not been observed yet.');
  });

  it('stale with a null timestamp falls through the same way', () => {
    expect(freshnessSentence(f({ state: 'stale', data_current_through: null, incomplete: true, unobserved: 2 })))
      .toBe('Observations are incomplete — 2 of 4 monitored components have not been observed yet.');
  });

  it('an unmonitored page says so rather than claiming freshness', () => {
    expect(freshnessSentence(f({ state: 'unknown', data_current_through: null, active: 0 })))
      .toBe('No monitored components on this page yet.');
  });

  it('TWO COUNTS PLURALISE TWO DIFFERENT WORDS in one sentence', () => {
    // `has/have` agrees with `unobserved`; `component/components` with `active`.
    // Driving both from one count is the obvious simplification and it is wrong.
    expect(freshnessSentence(f({ state: 'unknown', data_current_through: null, incomplete: true, unobserved: 1, active: 1 })))
      .toBe('Observations are incomplete — 1 of 1 monitored component has not been observed yet.');
    expect(freshnessSentence(f({ state: 'unknown', data_current_through: null, incomplete: true, unobserved: 3, active: 1 })))
      .toContain('have not been observed');
  });
});
