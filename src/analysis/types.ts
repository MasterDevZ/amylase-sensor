/** One grid cell measured in the browser: mean R, G, B, luminance SD, clipped fraction, excluded fraction. */
export type CellTuple = readonly [number, number, number, number, number, number];

export interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface GridMeasurement {
  readonly cols: number;
  readonly rows: number;
  readonly cells: readonly CellTuple[];
}

export interface PixelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface QualityIssue {
  readonly code: string;
  readonly severity: 'warn' | 'fail';
  readonly message: string;
}
