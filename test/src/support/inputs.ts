import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GridMeasurement } from '../../../src/analysis/types';
import type { PhotoInput } from '../../../src/sessions/session-service';
import { cell, grid, jitter } from '../analysis/fixtures';

/** A real JPEG (one of the reference graphs) used wherever a photo file is needed. */
export const sampleJpeg = (): Uint8Array =>
  new Uint8Array(
    readFileSync(path.join(__dirname, '..', '..', '..', 'Reference Doc', 'Image.jpg')),
  );

export const whiteGrid = (): GridMeasurement =>
  grid(12, 12, (row, col) => cell(232 + jitter(row * 12 + col, 2), 228, 220));

export const failingWhiteGrid = (): GridMeasurement =>
  grid(12, 12, () => cell(255, 255, 255, { clipped: 0.95 }));

export const tubeGrid = (r: number, g: number, b: number): GridMeasurement =>
  grid(6, 6, (row, col) =>
    cell(
      r + jitter(row * 6 + col, 4),
      g + jitter(row * 6 + col + 2, 4),
      b + jitter(row * 6 + col + 4, 4),
    ),
  );

const file = {
  name: 'IMG_0001.jpg',
  size: 2_000_000,
  previewSize: 120_000,
  type: 'image/jpeg' as const,
  source: 'camera' as const,
};

const image = { width: 1600, height: 1200 };
const region = { x: 600, y: 400, width: 300, height: 300 };

export const whiteInput = (gridOverride: GridMeasurement = whiteGrid()): PhotoInput => ({
  kind: 'white',
  file,
  image,
  grid: gridOverride,
});

export const blankInput = (): PhotoInput => ({
  kind: 'blank',
  file,
  image,
  region,
  grid: tubeGrid(70, 120, 200),
});

export const sampleInput = (label = 'Saliva A'): PhotoInput => ({
  kind: 'sample',
  file,
  image,
  region,
  grid: tubeGrid(150, 160, 90),
  sample: { label, notes: 'heated 5 min' },
});
