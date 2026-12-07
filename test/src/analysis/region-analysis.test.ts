import {
  compareWithBlank,
  formatSeparation,
  MEASURE_COUNT,
} from '../../../src/analysis/blank-comparison';
import { measureRegion } from '../../../src/analysis/region-analysis';
import { cell, grid, jitter } from './fixtures';

const NO_CORRECTION = { r: 1, g: 1, b: 1 };

const tube = (r: number, g: number, b: number) =>
  grid(6, 6, (row, col) =>
    cell(
      r + jitter(row * 6 + col, 4),
      g + jitter(row * 6 + col + 3, 4),
      b + jitter(row * 6 + col + 5, 4),
    ),
  );

describe('measureRegion', () => {
  it('applies the white gains and reports colour in several colour spaces', () => {
    const result = measureRegion(
      grid(6, 6, () => cell(100, 120, 200)),
      { r: 1.1, g: 1.05, b: 1 },
    );

    expect(result.status).toBe('pass');
    expect(result.raw).toEqual({ r: 100, g: 120, b: 200 });
    expect(result.corrected.r).toBeCloseTo(110, 6);
    expect(result.corrected.g).toBeCloseTo(126, 6);
    expect(result.hsv.h).toBeGreaterThan(200);
    expect(result.lab.b).toBeLessThan(0);
    expect(result.quantities.blue).toEqual({ mean: 200, sd: 0, n: 36 });
  });

  it('ignores glare-dominated and edge cells, with a warning', () => {
    const result = measureRegion(
      grid(6, 6, (row) => {
        if (row < 2) return cell(0, 0, 0, { excluded: 0.9 });
        if (row === 2) return cell(150, 150, 150, { sd: 60 });
        return cell(60, 110, 190);
      }),
      NO_CORRECTION,
    );

    expect(result.cellsUsed).toBe(18);
    expect(result.usedCells.slice(0, 18).every((used) => !used)).toBe(true);
    expect(result.issues.map((issue) => issue.code)).toContain('glare');
    expect(result.status).toBe('warn');
  });

  it('fails when almost nothing can be measured', () => {
    const result = measureRegion(
      grid(6, 6, () => cell(0, 0, 0, { excluded: 1 })),
      NO_CORRECTION,
    );

    expect(result.status).toBe('fail');
    expect(result.cellsUsed).toBe(0);
  });

  it('warns about very dark and near-saturated areas', () => {
    expect(measureRegion(tube(20, 20, 25), NO_CORRECTION).issues.map((i) => i.code)).toContain(
      'very-dark',
    );
    expect(measureRegion(tube(252, 240, 200), NO_CORRECTION).issues.map((i) => i.code)).toContain(
      'near-saturation',
    );
  });

  it('averages hue across the red wrap-around point correctly', () => {
    const result = measureRegion(
      grid(2, 2, (_, col) => (col === 0 ? cell(200, 30, 40) : cell(200, 40, 30))),
      NO_CORRECTION,
    );

    expect(Math.min(result.quantities.hue.mean, 360 - result.quantities.hue.mean)).toBeLessThan(4);
  });
});

describe('compareWithBlank', () => {
  const blank = measureRegion(tube(70, 120, 200), NO_CORRECTION);
  const sample = measureRegion(tube(150, 160, 90), NO_CORRECTION);

  it('ranks every measure by how clearly the sample differs from the blank', () => {
    const result = compareWithBlank(sample, blank);
    const separations = result.measures.map((measure) => measure.separation);

    expect(result.measures).toHaveLength(13);
    expect(MEASURE_COUNT).toBe(result.measures.length);
    expect(separations).toEqual([...separations].sort((a, b) => b - a));
    expect(result.bestMeasure).toBe(result.measures[0]?.key);
    expect(result.basis).toContain('Ranked');
  });

  it('reports the paper and Beer-Lambert style responses for each RGB channel', () => {
    const blue = compareWithBlank(sample, blank).measures.find((measure) => measure.key === 'blue');

    expect(blue?.change).toBeCloseTo(blue === undefined ? 0 : blue.sample - blue.blank, 10);
    expect(blue?.responses?.inverted).toBeCloseTo(255 - (blue?.sample ?? 0), 10);
    expect(blue?.responses?.difference).toBeCloseTo((blue?.blank ?? 0) - (blue?.sample ?? 0), 10);
    expect(blue?.responses?.absorbance).toBeCloseTo(
      Math.log10((blue?.blank ?? 1) / (blue?.sample ?? 1)),
      10,
    );
  });

  it('gives zero separation for an identical sample and reports hue change as a signed angle', () => {
    const same = compareWithBlank(blank, blank);
    const hue = compareWithBlank(sample, blank).measures.find((measure) => measure.key === 'hue');

    expect(same.measures.every((measure) => measure.separation === 0)).toBe(true);
    expect(hue?.change).toBeLessThan(0);
    expect(hue?.change).toBeGreaterThan(-180);
  });

  it('treats a noise-free difference as a maximally clear signal', () => {
    const flatBlank = measureRegion(
      grid(3, 3, () => cell(70, 120, 200)),
      NO_CORRECTION,
    );
    const flatSample = measureRegion(
      grid(3, 3, () => cell(150, 160, 90)),
      NO_CORRECTION,
    );

    const deltaE = compareWithBlank(flatSample, flatBlank).measures.find(
      (measure) => measure.key === 'deltaE',
    );

    expect(deltaE?.separation).toBe(1e6);
    expect(deltaE?.change).toBeGreaterThan(40);
  });

  it('shows separations above 1000 as ">1000" rather than with false precision', () => {
    expect(formatSeparation(27351.84)).toBe('>1000');
    expect(formatSeparation(1000)).toBe('1000.0');
    expect(formatSeparation(12.345)).toBe('12.3');
  });
});
