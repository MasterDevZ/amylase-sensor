import { chromaticity, luma } from './color';
import { mean, robustInliers } from './stats';
import type { GridMeasurement, Rgb } from './types';

const OUTLIER_K = 3.5;
const LUMA_SPREAD_FLOOR = 1.5;
const SHARE_SPREAD_FLOOR = 0.4;

export interface Cell {
  readonly index: number;
  readonly color: Rgb;
  readonly lumaSd: number;
  readonly clipped: number;
  readonly excluded: number;
}

export const toCells = (grid: GridMeasurement): Cell[] =>
  grid.cells.map(([r, g, b, lumaSd, clipped, excluded], index) => ({
    index,
    color: { r, g, b },
    lumaSd,
    clipped,
    excluded,
  }));

export const averageColor = (cells: readonly Cell[]): Rgb => ({
  r: mean(cells.map((cell) => cell.color.r)),
  g: mean(cells.map((cell) => cell.color.g)),
  b: mean(cells.map((cell) => cell.color.b)),
});

export const cellMask = (cells: readonly Cell[], used: readonly Cell[]): boolean[] => {
  const usedIndexes = new Set(used.map((cell) => cell.index));
  return cells.map((cell) => usedIndexes.has(cell.index));
};

/** Drops cells whose brightness or colour balance is an outlier (shadows, edges, stray objects). */
export const keepConsistentCells = (cells: readonly Cell[]): Cell[] => {
  if (cells.length < 3) {
    return [...cells];
  }
  const lumaOk = robustInliers(
    cells.map((cell) => luma(cell.color)),
    OUTLIER_K,
    LUMA_SPREAD_FLOOR,
  );
  const redShareOk = robustInliers(
    cells.map((cell) => chromaticity(cell.color).r),
    OUTLIER_K,
    SHARE_SPREAD_FLOOR,
  );
  const blueShareOk = robustInliers(
    cells.map((cell) => chromaticity(cell.color).b),
    OUTLIER_K,
    SHARE_SPREAD_FLOOR,
  );
  return cells.filter(
    (_, index) =>
      lumaOk[index] === true && redShareOk[index] === true && blueShareOk[index] === true,
  );
};
