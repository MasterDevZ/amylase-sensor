import {
  chromaticity,
  hueDifference,
  luma,
  toHex,
  toHsv,
  toLab,
} from '../../../src/analysis/color';
import { median, percentile, robustInliers, separation } from '../../../src/analysis/stats';

describe('colour conversions', () => {
  it.each([
    [
      { r: 255, g: 0, b: 0 },
      { h: 0, s: 100, v: 100 },
    ],
    [
      { r: 0, g: 255, b: 0 },
      { h: 120, s: 100, v: 100 },
    ],
    [
      { r: 0, g: 0, b: 255 },
      { h: 240, s: 100, v: 100 },
    ],
    [
      { r: 255, g: 255, b: 0 },
      { h: 60, s: 100, v: 100 },
    ],
    [
      { r: 255, g: 0, b: 128 },
      { h: 329.88, s: 100, v: 100 },
    ],
    [
      { r: 0, g: 0, b: 0 },
      { h: 0, s: 0, v: 0 },
    ],
  ])('converts %p to HSV', (rgb, hsv) => {
    const result = toHsv(rgb);
    expect(result.h).toBeCloseTo(hsv.h, 1);
    expect(result.s).toBeCloseTo(hsv.s, 5);
    expect(result.v).toBeCloseTo(hsv.v, 5);
  });

  it('converts to CIE Lab (D65)', () => {
    const white = toLab({ r: 255, g: 255, b: 255 });
    const red = toLab({ r: 255, g: 0, b: 0 });
    const dark = toLab({ r: 1, g: 1, b: 1 });

    expect(white.l).toBeCloseTo(100, 2);
    expect(Math.abs(white.a) + Math.abs(white.b)).toBeLessThan(0.01);
    expect(red.l).toBeCloseTo(53.24, 1);
    expect(red.a).toBeCloseTo(80.09, 1);
    expect(red.b).toBeCloseTo(67.2, 1);
    expect(dark.l).toBeCloseTo(0.27, 1);
  });

  it('computes luma, channel shares, hue differences and hex', () => {
    expect(luma({ r: 100, g: 100, b: 100 })).toBeCloseTo(100, 10);
    expect(chromaticity({ r: 50, g: 25, b: 25 })).toEqual({ r: 50, g: 25, b: 25 });
    expect(chromaticity({ r: 0, g: 0, b: 0 }).r).toBeCloseTo(33.33, 2);
    expect(hueDifference(10, 350)).toBe(20);
    expect(hueDifference(350, 10)).toBe(-20);
    expect(toHex({ r: 300, g: 15.6, b: -4 })).toBe('#ff1000');
  });
});

describe('statistics', () => {
  it('computes percentiles, medians and robust inliers', () => {
    expect(percentile([], 0.5)).toBe(0);
    expect(median([5, 1, 3])).toBe(3);
    expect(percentile([0, 10], 0.9)).toBeCloseTo(9, 10);
    expect(robustInliers([10, 10.5, 9.5, 10.2, 40], 3.5, 0.1)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
  });

  it('measures separation between two summaries', () => {
    expect(separation({ mean: 10, sd: 1, n: 4 }, { mean: 12, sd: 1, n: 4 })).toBeCloseTo(
      2 / Math.sqrt(0.5),
      10,
    );
    expect(separation({ mean: 10, sd: 0, n: 4 }, { mean: 10, sd: 0, n: 4 })).toBe(0);
    expect(separation({ mean: 10, sd: 0, n: 4 }, { mean: 11, sd: 0, n: 4 })).toBe(1e6);
  });
});
