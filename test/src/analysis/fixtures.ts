import type { CellTuple, GridMeasurement } from '../../../src/analysis/types';

export const cell = (
  r: number,
  g: number,
  b: number,
  extra: Partial<{ sd: number; clipped: number; excluded: number }> = {},
): CellTuple => [r, g, b, extra.sd ?? 2, extra.clipped ?? 0, extra.excluded ?? 0];

/** A cols x rows grid whose cell colour is chosen per position. */
export const grid = (
  cols: number,
  rows: number,
  pick: (row: number, col: number) => CellTuple,
): GridMeasurement => ({
  cols,
  rows,
  cells: Array.from({ length: cols * rows }, (_, index) =>
    pick(Math.floor(index / cols), index % cols),
  ),
});

/** Deterministic +/- jitter so cells are not perfectly identical. */
export const jitter = (index: number, amount: number): number =>
  (((index * 7919) % 11) / 10 - 0.5) * amount;

/** RGBA pixel buffer filled by a colour function. */
export const pixels = (
  width: number,
  height: number,
  color: (x: number, y: number) => [number, number, number],
): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const [r, g, b] = color(x, y);
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return data;
};
