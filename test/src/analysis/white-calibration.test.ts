import { calibrateWhite } from '../../../src/analysis/white-calibration';
import type { QualityIssue } from '../../../src/analysis/types';
import { cell, grid, jitter } from './fixtures';

const codes = (issues: readonly QualityIssue[]): string[] => issues.map((issue) => issue.code);

describe('calibrateWhite', () => {
  it('passes a well-lit white paper and maps it to 255, 255, 255', () => {
    const result = calibrateWhite(
      grid(12, 12, (row, col) => cell(230 + jitter(row * 12 + col, 2), 225, 215)),
    );

    expect(result.status).toBe('pass');
    expect(result.cellsUsed).toBe(144);
    expect(result.measuredWhite.g).toBeCloseTo(225, 5);
    expect(result.measuredWhite.r * result.gains.r).toBeCloseTo(255, 5);
    expect(result.measuredWhite.b * result.gains.b).toBeCloseTo(255, 5);
    expect(result.issues).toEqual([]);
  });

  it('ignores a dark border and shadow cells and still calibrates from the paper', () => {
    const result = calibrateWhite(
      grid(12, 12, (row, col) => (row < 2 || col < 2 ? cell(60, 58, 55) : cell(228, 224, 216))),
    );

    expect(result.status).toBe('pass');
    expect(result.cellsUsed).toBe(100);
    expect(result.usedCells[0]).toBe(false);
  });

  it('fails a very dark white photo', () => {
    const result = calibrateWhite(grid(12, 12, () => cell(40, 40, 40)));

    expect(result.status).toBe('fail');
    expect(codes(result.issues)).toContain('too-dark');
  });

  it('fails an overexposed white photo', () => {
    const result = calibrateWhite(grid(12, 12, () => cell(255, 255, 255, { clipped: 0.5 })));

    expect(result.status).toBe('fail');
    expect(codes(result.issues)).toContain('overexposed');
  });

  it('fails a strongly coloured "white"', () => {
    const result = calibrateWhite(grid(12, 12, () => cell(230, 200, 120)));

    expect(result.status).toBe('fail');
    expect(codes(result.issues)).toContain('not-white');
  });

  it('warns about colour tints, uneven lighting and near-saturation', () => {
    const tinted = calibrateWhite(grid(12, 12, () => cell(230, 220, 175)));
    const uneven = calibrateWhite(
      grid(12, 12, (row) => cell(170 + row * 6, 168 + row * 6, 165 + row * 6)),
    );
    const bright = calibrateWhite(grid(12, 12, () => cell(252, 251, 250)));

    expect(codes(tinted.issues)).toEqual(['colour-tint']);
    expect(codes(uneven.issues)).toEqual(['uneven-light']);
    expect(codes(bright.issues)).toEqual(['near-saturation']);
    expect([tinted.status, uneven.status, bright.status]).toEqual(['warn', 'warn', 'warn']);
  });

  it('warns when only part of the frame is paper and fails when too little is', () => {
    const partial = calibrateWhite(
      grid(10, 10, (row) => (row < 5 ? cell(225, 222, 218) : cell(120, 110, 90))),
    );
    const little = calibrateWhite(
      grid(10, 10, (row) => (row < 2 ? cell(225, 222, 218) : cell(120, 110, 90))),
    );

    expect(codes(partial.issues)).toEqual(['partial-paper']);
    expect(little.status).toBe('fail');
    expect(codes(little.issues)).toContain('paper-not-found');
  });

  it('handles an empty grid without crashing', () => {
    const result = calibrateWhite({ cols: 0, rows: 0, cells: [] });

    expect(result.status).toBe('fail');
    expect(result.clippedCellPercent).toBe(0);
  });
});
