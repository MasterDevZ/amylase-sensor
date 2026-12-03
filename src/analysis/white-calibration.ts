import { averageColor, cellMask, keepConsistentCells, toCells, type Cell } from './cells';
import { luma } from './color';
import { failure, statusFromIssues, warning } from './quality';
import { median, percentile } from './stats';
import type { CheckStatus, GridMeasurement, QualityIssue, Rgb } from './types';

export const WHITE_TARGET: Rgb = { r: 255, g: 255, b: 255 };

export interface WhiteCalibration {
  readonly status: CheckStatus;
  readonly measuredWhite: Rgb;
  readonly target: Rgb;
  /** Per-channel multipliers that map the measured white onto the target. */
  readonly gains: Rgb;
  readonly cellsUsed: number;
  readonly cellsTotal: number;
  readonly usedCells: readonly boolean[];
  /** (95th - 5th percentile brightness) / median brightness of the paper cells, in percent. */
  readonly brightnessSpreadPercent: number;
  readonly clippedCellPercent: number;
  readonly issues: readonly QualityIssue[];
}

const LIMITS = {
  clippedCellFraction: 0.02,
  brightClusterRatio: 0.8,
  edgeSdFloor: 12,
  edgeSdFactor: 3,
  minUsedFraction: 0.25,
  partialPaperFraction: 0.6,
  overexposedFraction: 0.5,
  minWhiteLuma: 90,
  nearSaturation: 250,
  unevenSpreadPercent: 15,
  tintWarnRatio: 1.25,
  tintFailRatio: 1.6,
} as const;

const gain = (channel: number): number => (channel > 1 ? WHITE_TARGET.r / channel : 0);

interface Evidence {
  readonly cells: readonly Cell[];
  readonly bright: readonly Cell[];
  readonly used: readonly Cell[];
  readonly measuredWhite: Rgb;
  readonly gains: Rgb;
  readonly brightnessSpreadPercent: number;
}

const assess = ({
  cells,
  bright,
  used,
  measuredWhite,
  gains,
  brightnessSpreadPercent,
}: Evidence): QualityIssue[] => {
  const issues: QualityIssue[] = [];
  const clippedBright = bright.filter((cell) => cell.clipped > LIMITS.clippedCellFraction).length;
  if (bright.length > 0 && clippedBright / bright.length >= LIMITS.overexposedFraction) {
    issues.push(
      failure(
        'overexposed',
        'The white photo is overexposed (too bright to measure). Reduce the light or move the phone slightly back, then retake it.',
      ),
    );
  }
  if (used.length === 0 || used.length < LIMITS.minUsedFraction * cells.length) {
    issues.push(
      failure(
        'paper-not-found',
        'Not enough plain white paper was found. Fill most of the photo with the white paper and retake it.',
      ),
    );
  } else if (used.length < LIMITS.partialPaperFraction * cells.length) {
    issues.push(
      warning(
        'partial-paper',
        'Only part of the photo looks like plain white paper; the rest was ignored. Filling the frame with paper is more reliable.',
      ),
    );
  }
  if (used.length === 0) {
    return issues;
  }
  if (luma(measuredWhite) < LIMITS.minWhiteLuma) {
    issues.push(
      failure('too-dark', 'The white photo is too dark. Check the LED is on and retake it.'),
    );
  }
  const brightest = Math.max(measuredWhite.r, measuredWhite.g, measuredWhite.b);
  if (brightest >= LIMITS.nearSaturation) {
    issues.push(
      warning(
        'near-saturation',
        'The paper is close to the brightest value the camera can record, so the colour correction is less precise.',
      ),
    );
  }
  if (brightnessSpreadPercent > LIMITS.unevenSpreadPercent) {
    issues.push(
      warning(
        'uneven-light',
        `Lighting across the paper is uneven (${brightnessSpreadPercent.toFixed(1)}% brightness spread). Check for shadows.`,
      ),
    );
  }
  const channelGains = [gains.r, gains.g, gains.b];
  if (Math.min(...channelGains) > 0) {
    const tint = Math.max(...channelGains) / Math.min(...channelGains);
    if (tint > LIMITS.tintFailRatio) {
      issues.push(
        failure(
          'not-white',
          'The paper looks strongly coloured rather than white. Use plain white paper with the box LED on.',
        ),
      );
    } else if (tint > LIMITS.tintWarnRatio) {
      issues.push(
        warning(
          'colour-tint',
          'The photo has a noticeable colour tint. It will be corrected, but check the paper is plain white.',
        ),
      );
    }
  }
  return issues;
};

/** Finds the plain-paper cells of a white-paper photo and derives per-channel gains to 255, 255, 255. */
export const calibrateWhite = (grid: GridMeasurement): WhiteCalibration => {
  const cells = toCells(grid);
  const brightThreshold =
    LIMITS.brightClusterRatio *
    percentile(
      cells.map((cell) => luma(cell.color)),
      0.9,
    );
  const bright = cells.filter((cell) => luma(cell.color) >= brightThreshold);
  const edgeLimit = Math.max(
    LIMITS.edgeSdFloor,
    LIMITS.edgeSdFactor * median(bright.map((cell) => cell.lumaSd)),
  );
  const used = keepConsistentCells(
    bright.filter((cell) => cell.clipped <= LIMITS.clippedCellFraction && cell.lumaSd <= edgeLimit),
  );
  const measuredWhite = used.length > 0 ? averageColor(used) : { r: 0, g: 0, b: 0 };
  const gains = { r: gain(measuredWhite.r), g: gain(measuredWhite.g), b: gain(measuredWhite.b) };
  const usedLumas = used.map((cell) => luma(cell.color));
  const brightnessSpreadPercent =
    usedLumas.length > 0
      ? (100 * (percentile(usedLumas, 0.95) - percentile(usedLumas, 0.05))) / median(usedLumas)
      : 0;
  const issues = assess({ cells, bright, used, measuredWhite, gains, brightnessSpreadPercent });
  return {
    status: statusFromIssues(issues),
    measuredWhite,
    target: WHITE_TARGET,
    gains,
    cellsUsed: used.length,
    cellsTotal: cells.length,
    usedCells: cellMask(cells, used),
    brightnessSpreadPercent,
    clippedCellPercent:
      cells.length === 0
        ? 0
        : (100 * cells.filter((cell) => cell.clipped > LIMITS.clippedCellFraction).length) /
          cells.length,
    issues,
  };
};
