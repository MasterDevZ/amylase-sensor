export const MAX_SEPARATION = 1e6;

export interface SummaryStats {
  readonly mean: number;
  readonly sd: number;
  readonly n: number;
}

export const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

export const sampleStandardDeviation = (values: readonly number[]): number => {
  if (values.length < 2) {
    return 0;
  }
  const average = mean(values);
  const squares = values.reduce((sum, value) => sum + (value - average) ** 2, 0);
  return Math.sqrt(squares / (values.length - 1));
};

/** Linear-interpolated percentile; 'fraction' is between 0 and 1. Returns 0 for no values. */
export const percentile = (values: readonly number[], fraction: number): number => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * fraction;
  const lower = sorted[Math.floor(position)] ?? 0;
  const upper = sorted[Math.ceil(position)] ?? lower;
  return lower + (upper - lower) * (position - Math.floor(position));
};

export const median = (values: readonly number[]): number => percentile(values, 0.5);

/** Marks values within k robust standard deviations (1.4826 x MAD, at least 'floor') of the median. */
export const robustInliers = (values: readonly number[], k: number, floor: number): boolean[] => {
  const center = median(values);
  const spread = Math.max(1.4826 * median(values.map((value) => Math.abs(value - center))), floor);
  return values.map((value) => Math.abs(value - center) <= k * spread);
};

export const summarize = (values: readonly number[]): SummaryStats => ({
  mean: mean(values),
  sd: sampleStandardDeviation(values),
  n: values.length,
});

/** Welch-style separation: |difference of means| divided by their combined standard error. */
export const separation = (a: SummaryStats, b: SummaryStats): number => {
  const difference = Math.abs(a.mean - b.mean);
  const standardError = Math.sqrt(a.sd ** 2 / Math.max(a.n, 1) + b.sd ** 2 / Math.max(b.n, 1));
  if (standardError > 1e-9) {
    return Math.min(difference / standardError, MAX_SEPARATION);
  }
  return difference > 1e-9 ? MAX_SEPARATION : 0;
};
