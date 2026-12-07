import type { CellTuple, GridMeasurement, PixelRect } from './types';

/** 'white': keep every pixel and count saturated ones. 'region': drop glare and black pixels. */
export type PixelMode = 'white' | 'region';

const CLIP_LEVEL = 254;
const GLARE_MIN_CHANNEL = 235;
const DARK_MAX_CHANNEL = 8;

const round = (value: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

/** Splits 'rect' into cols x rows cells and measures each cell from RGBA pixel data. */
export const measureGrid = (
  pixels: Uint8ClampedArray,
  imageWidth: number,
  rect: PixelRect,
  cols: number,
  rows: number,
  mode: PixelMode,
): GridMeasurement => {
  const cells: CellTuple[] = [];
  for (let row = 0; row < rows; row += 1) {
    const top = rect.y + Math.floor((row * rect.height) / rows);
    const bottom = rect.y + Math.floor(((row + 1) * rect.height) / rows);
    for (let col = 0; col < cols; col += 1) {
      const left = rect.x + Math.floor((col * rect.width) / cols);
      const right = rect.x + Math.floor(((col + 1) * rect.width) / cols);
      let total = 0;
      let used = 0;
      let clipped = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumLuma = 0;
      let sumLumaSquared = 0;

      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          const offset = (y * imageWidth + x) * 4;
          const r = pixels[offset] ?? 0;
          const g = pixels[offset + 1] ?? 0;
          const b = pixels[offset + 2] ?? 0;
          const max = Math.max(r, g, b);
          total += 1;
          if (max >= CLIP_LEVEL) {
            clipped += 1;
          }
          const isGlare = Math.min(r, g, b) >= GLARE_MIN_CHANNEL;
          if (mode === 'region' && (isGlare || max <= DARK_MAX_CHANNEL)) {
            continue;
          }
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          used += 1;
          sumR += r;
          sumG += g;
          sumB += b;
          sumLuma += luma;
          sumLumaSquared += luma * luma;
        }
      }

      const safeTotal = Math.max(total, 1);
      if (used === 0) {
        cells.push([0, 0, 0, 0, round(clipped / safeTotal, 4), 1]);
        continue;
      }

      const meanLuma = sumLuma / used;
      const lumaSd = Math.sqrt(Math.max(sumLumaSquared / used - meanLuma * meanLuma, 0));
      cells.push([
        round(sumR / used, 2),
        round(sumG / used, 2),
        round(sumB / used, 2),
        round(lumaSd, 2),
        round(clipped / safeTotal, 4),
        round(1 - used / safeTotal, 4),
      ]);
    }
  }
  return { cols, rows, cells };
};
