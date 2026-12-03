import { averageColor, cellMask, keepConsistentCells, toCells } from './cells';
import { applyGains, chromaticity, hueDifference, toHsv, toLab, type Hsv, type Lab } from './color';
import { failure, statusFromIssues, warning } from './quality';
import { median, summarize, type SummaryStats } from './stats';
import type { CheckStatus, GridMeasurement, QualityIssue, Rgb } from './types';

export type QuantityKey =
  | 'red'
  | 'green'
  | 'blue'
  | 'hue'
  | 'saturation'
  | 'value'
  | 'lightness'
  | 'labA'
  | 'labB'
  | 'redShare'
  | 'greenShare'
  | 'blueShare';

export interface RegionMeasurement {
  readonly status: CheckStatus;
  readonly raw: Rgb;
  /** Raw colour multiplied by the session's white-calibration gains. */
  readonly corrected: Rgb;
  readonly hsv: Hsv;
  readonly lab: Lab;
  readonly cellsUsed: number;
  readonly cellsTotal: number;
  readonly usedCells: readonly boolean[];
  readonly quantities: Readonly<Record<QuantityKey, SummaryStats>>;
  readonly issues: readonly QualityIssue[];
}

const LIMITS = {
  maxExcludedFraction: 0.6,
  edgeSdFloor: 12,
  edgeSdFactor: 3,
  minCells: 4,
  glareWarnFraction: 0.6,
  minValuePercent: 15,
  nearSaturation: 250,
} as const;

const circularMeanDegrees = (angles: readonly number[]): number => {
  const sin = angles.reduce((sum, angle) => sum + Math.sin((angle * Math.PI) / 180), 0);
  const cos = angles.reduce((sum, angle) => sum + Math.cos((angle * Math.PI) / 180), 0);
  return ((Math.atan2(sin, cos) * 180) / Math.PI + 360) % 360;
};

const summarizeHue = (hues: readonly number[]): SummaryStats => {
  const center = circularMeanDegrees(hues);
  const stats = summarize(hues.map((hue) => center + hueDifference(hue, center)));
  return { ...stats, mean: ((stats.mean % 360) + 360) % 360 };
};

const summarizeQuantities = (colors: readonly Rgb[]): Record<QuantityKey, SummaryStats> => {
  const hsv = colors.map(toHsv);
  const lab = colors.map(toLab);
  const shares = colors.map(chromaticity);
  return {
    red: summarize(colors.map((color) => color.r)),
    green: summarize(colors.map((color) => color.g)),
    blue: summarize(colors.map((color) => color.b)),
    hue: summarizeHue(hsv.map((value) => value.h)),
    saturation: summarize(hsv.map((value) => value.s)),
    value: summarize(hsv.map((value) => value.v)),
    lightness: summarize(lab.map((value) => value.l)),
    labA: summarize(lab.map((value) => value.a)),
    labB: summarize(lab.map((value) => value.b)),
    redShare: summarize(shares.map((share) => share.r)),
    greenShare: summarize(shares.map((share) => share.g)),
    blueShare: summarize(shares.map((share) => share.b)),
  };
};

const assess = (cellsUsed: number, cellsTotal: number, corrected: Rgb): QualityIssue[] => {
  const issues: QualityIssue[] = [];
  if (cellsUsed < LIMITS.minCells) {
    issues.push(
      failure(
        'no-usable-area',
        'Too little of the selected area could be measured (glare, edges or shadows). Select a smaller box in the middle of the liquid.',
      ),
    );
    return issues;
  }
  if (cellsUsed < LIMITS.glareWarnFraction * cellsTotal) {
    issues.push(
      warning(
        'glare',
        'Part of the selected area was ignored because of glare or edges. A smaller box in the middle of the liquid is more reliable.',
      ),
    );
  }
  if (toHsv(corrected).v < LIMITS.minValuePercent) {
    issues.push(
      warning('very-dark', 'The selected area is very dark, so colours are less reliable.'),
    );
  }
  if (Math.max(corrected.r, corrected.g, corrected.b) >= LIMITS.nearSaturation) {
    issues.push(
      warning(
        'near-saturation',
        'The selected area is close to the brightest value the camera can record.',
      ),
    );
  }
  return issues;
};

/** Measures the liquid inside a tube photo's selected area, corrected with the session's white gains. */
export const measureRegion = (grid: GridMeasurement, gains: Rgb): RegionMeasurement => {
  const cells = toCells(grid);
  const valid = cells.filter((cell) => cell.excluded <= LIMITS.maxExcludedFraction);
  const edgeLimit = Math.max(
    LIMITS.edgeSdFloor,
    LIMITS.edgeSdFactor * median(valid.map((cell) => cell.lumaSd)),
  );
  const used = keepConsistentCells(valid.filter((cell) => cell.lumaSd <= edgeLimit));
  const raw = averageColor(used);
  const corrected = applyGains(raw, gains);
  const issues = assess(used.length, cells.length, corrected);
  return {
    status: statusFromIssues(issues),
    raw,
    corrected,
    hsv: toHsv(corrected),
    lab: toLab(corrected),
    cellsUsed: used.length,
    cellsTotal: cells.length,
    usedCells: cellMask(cells, used),
    quantities: summarizeQuantities(used.map((cell) => applyGains(cell.color, gains))),
    issues,
  };
};
