export type PublicMetric = {
  name: string;
  suffix: string;
  decimal_places: number;
  y_axis_min: number | null;
  y_axis_max: number | null;
  samples: { at: string; value: number; hour: number }[];
};

export function scale(metric: PublicMetric) {
  const values = metric.samples.map(point => point.value);
  const lower = metric.y_axis_min ?? Math.min(...values, 0);
  const upper = metric.y_axis_max ?? Math.max(...values, lower + 1);
  const start = metric.y_axis_min ?? Math.min(lower, upper - 1);
  return (value: number) => Math.max(0, Math.min(100, 100 * (value - start) / (upper - start)));
}
