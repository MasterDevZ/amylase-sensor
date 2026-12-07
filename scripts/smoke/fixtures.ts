import type { CellTuple, GridMeasurement } from '../../src/analysis/types';
import type { PhotoInput } from '../../src/sessions/session-service';
import type { PhotoKind, PhotoSource } from '../../src/sessions/types';

export const BLOCK_TEST_USERNAME = 'smoke-blocktest';
export const EVIL_ORIGIN = 'https://evil.example';
export const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

export const uniformGrid = (cols: number, rows: number, cell: CellTuple): GridMeasurement => ({
  cols,
  rows,
  cells: Array.from(
    { length: cols * rows },
    (_, index): CellTuple => [
      Math.min(255, cell[0] + (index % 3) - 1),
      cell[1],
      cell[2],
      cell[3],
      cell[4],
      cell[5],
    ],
  ),
});

const GRIDS: Readonly<Record<PhotoKind, GridMeasurement>> = {
  white: uniformGrid(12, 12, [231, 226, 218, 2, 0, 0]),
  blank: uniformGrid(6, 6, [70, 120, 200, 3, 0, 0.05]),
  sample: uniformGrid(6, 6, [150, 160, 90, 3, 0, 0.05]),
};

export const OVEREXPOSED_WHITE = uniformGrid(12, 12, [255, 255, 255, 0, 0.95, 0]);

/** The body of POST api/session/photos; `size` must equal the number of bytes uploaded afterwards. */
export const photoRequest = (
  kind: PhotoKind,
  size: number,
  options: {
    readonly name?: string;
    readonly source?: PhotoSource;
    readonly grid?: GridMeasurement;
    readonly previewSize?: number;
    readonly sample?: { readonly label: string; readonly notes: string };
  } = {},
): PhotoInput => ({
  kind,
  file: {
    name: options.name ?? `${kind}.jpg`,
    type: 'image/jpeg',
    size,
    previewSize: options.previewSize ?? size,
    source: options.source ?? 'camera',
  },
  image: { width: 1600, height: 1200 },
  ...(kind === 'white' ? {} : { region: { x: 600, y: 400, width: 300, height: 300 } }),
  grid: options.grid ?? GRIDS[kind],
  ...(options.sample === undefined ? {} : { sample: options.sample }),
});
