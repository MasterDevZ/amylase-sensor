import { hueDifference } from './color';
import type { QuantityKey, RegionMeasurement } from './region-analysis';
import { MAX_SEPARATION, separation } from './stats';

export type MeasureKey = QuantityKey | 'deltaE';

export interface ChannelResponses {
  /** 255 - I(sample), as in Abughrin et al. 2022 (equation 1). */
  readonly inverted: number;
  /** I(blank) - I(sample). */
  readonly difference: number;
  /** log10(I(blank) / I(sample)): the Beer-Lambert style absorbance. */
  readonly absorbance: number;
}

export interface MeasureComparison {
  readonly key: MeasureKey;
  readonly label: string;
  readonly unit: string;
  readonly blank: number;
  readonly sample: number;
  readonly change: number;
  readonly separation: number;
  readonly responses?: ChannelResponses;
}

export interface BlankComparison {
  readonly bestMeasure: MeasureKey;
  /** Sorted from clearest to weakest signal. */
  readonly measures: readonly MeasureComparison[];
  readonly basis: string;
}

const MEASURES: readonly { key: QuantityKey; label: string; unit: string }[] = [
  { key: 'red', label: 'Red channel', unit: '' },
  { key: 'green', label: 'Green channel', unit: '' },
  { key: 'blue', label: 'Blue channel', unit: '' },
  { key: 'hue', label: 'Hue', unit: '°' },
  { key: 'saturation', label: 'Saturation', unit: '%' },
  { key: 'value', label: 'Brightness (HSV value)', unit: '' },
  { key: 'lightness', label: 'Lightness (L*)', unit: '' },
  { key: 'labA', label: 'Green-red axis (a*)', unit: '' },
  { key: 'labB', label: 'Blue-yellow axis (b*)', unit: '' },
  { key: 'redShare', label: 'Red share', unit: '%' },
  { key: 'greenShare', label: 'Green share', unit: '%' },
  { key: 'blueShare', label: 'Blue share', unit: '%' },
];

/** Every comparison ranks this many measures: the quantities above plus Delta E. */
export const MEASURE_COUNT = MEASURES.length + 1;

const CHANNELS: ReadonlySet<QuantityKey> = new Set(['red', 'green', 'blue']);
const MIN_INTENSITY = 0.5;

export const BASIS =
  'Ranked by separation from the blank: |change| divided by the combined standard error of the grid cells (larger = clearer signal). Once standards are calibrated, this turns into U/mL.';

/** Above this the difference is essentially noise-free, so more digits would be false precision. */
const SEPARATION_DISPLAY_LIMIT = 1000;

export const formatSeparation = (value: number): string =>
  value > SEPARATION_DISPLAY_LIMIT ? `>${String(SEPARATION_DISPLAY_LIMIT)}` : value.toFixed(1);

const channelResponses = (blank: number, sample: number): ChannelResponses => ({
  inverted: 255 - sample,
  difference: blank - sample,
  absorbance: Math.log10(Math.max(blank, MIN_INTENSITY) / Math.max(sample, MIN_INTENSITY)),
});

const deltaE = (sample: RegionMeasurement, blank: RegionMeasurement): MeasureComparison => {
  const axes = ['lightness', 'labA', 'labB'] as const;
  const change = Math.sqrt(
    axes.reduce(
      (sum, axis) => sum + (sample.quantities[axis].mean - blank.quantities[axis].mean) ** 2,
      0,
    ),
  );
  const standardError = Math.sqrt(
    axes.reduce((sum, axis) => {
      const s = sample.quantities[axis];
      const b = blank.quantities[axis];
      return sum + s.sd ** 2 / Math.max(s.n, 1) + b.sd ** 2 / Math.max(b.n, 1);
    }, 0),
  );
  const clear = change > 1e-9 ? MAX_SEPARATION : 0;
  return {
    key: 'deltaE',
    label: 'overall colour difference (ΔE)',
    unit: '',
    blank: 0,
    sample: change,
    change,
    separation: standardError > 1e-9 ? Math.min(change / standardError, MAX_SEPARATION) : clear,
  };
};

/** Compares a sample with the session blank on every colour measure and ranks them by signal clarity. */
export const compareWithBlank = (
  sample: RegionMeasurement,
  blank: RegionMeasurement,
): BlankComparison => {
  const measures: MeasureComparison[] = MEASURES.map(({ key, label, unit }) => {
    const s = sample.quantities[key];
    const b = blank.quantities[key];
    const change = key === 'hue' ? hueDifference(s.mean, b.mean) : s.mean - b.mean;
    return {
      key,
      label,
      unit,
      blank: b.mean,
      sample: s.mean,
      change,
      separation: separation({ ...s, mean: b.mean + change }, b),
      ...(CHANNELS.has(key) ? { responses: channelResponses(b.mean, s.mean) } : {}),
    };
  });
  measures.push(deltaE(sample, blank));
  const ranked = measures.sort((a, b) => b.separation - a.separation);
  return {
    bestMeasure: ranked[0]?.key ?? 'deltaE',
    measures: ranked,
    basis: BASIS,
  };
};
