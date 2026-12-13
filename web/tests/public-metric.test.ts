import { expect, test } from 'vitest';
import { scale } from '../src/lib/public-metric';
import { MetricPatchRequest } from '../src/lib/contract/schemas';

const empty = { name: 'Latency', decimal_places: 1, suffix: 'ms', y_axis_min: null, y_axis_max: null, samples: [] };
test('uses the declared range and clips bar heights without altering readings', () => {
  const height = scale({ ...empty, y_axis_min: 10, y_axis_max: 20 });
  expect([0, 10, 15, 20, 200].map(height)).toEqual([0, 0, 50, 100, 100]);
});
test('automatic bounds handle negative and constant readings', () => {
  const height = scale({ ...empty, samples: [{ at: '', value: -1, hour: 1 }, { at: '', value: 1, hour: 0 }] });
  expect(height(0)).toBe(50);
  expect(scale(empty)(0)).toBe(0);
});
test('only explicit booleans are accepted for publishing', () => {
  for (const value of [1, 'false', null]) expect(MetricPatchRequest.safeParse({ show_on_page: value }).success).toBe(false);
  expect(MetricPatchRequest.parse({ show_on_page: false })).toEqual({ show_on_page: false });
});
