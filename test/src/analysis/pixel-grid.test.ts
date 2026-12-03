import { measureGrid } from '../../../src/analysis/pixel-grid';
import { pixels } from './fixtures';

describe('measureGrid', () => {
  it('averages each cell of the selected rectangle', () => {
    const data = pixels(4, 2, (x) => (x < 2 ? [200, 100, 50] : [10, 20, 30]));

    const result = measureGrid(data, 4, { x: 0, y: 0, width: 4, height: 2 }, 2, 1, 'white');

    expect(result).toEqual({
      cols: 2,
      rows: 1,
      cells: [
        [200, 100, 50, 0, 0, 0],
        [10, 20, 30, 0, 0, 0],
      ],
    });
  });

  it('counts saturated pixels in white mode but keeps them in the average', () => {
    const data = pixels(2, 1, (x) => (x === 0 ? [255, 255, 255] : [245, 245, 245]));

    const [only] = measureGrid(data, 2, { x: 0, y: 0, width: 2, height: 1 }, 1, 1, 'white').cells;

    expect(only?.[0]).toBe(250);
    expect(only?.[4]).toBe(0.5);
    expect(only?.[5]).toBe(0);
  });

  it('drops glare and black pixels in region mode', () => {
    const data = pixels(
      4,
      1,
      (x) =>
        [
          [250, 250, 250],
          [2, 2, 2],
          [40, 80, 160],
          [60, 100, 180],
        ][x] as [number, number, number],
    );

    const [only] = measureGrid(data, 4, { x: 0, y: 0, width: 4, height: 1 }, 1, 1, 'region').cells;

    expect(only?.slice(0, 3)).toEqual([50, 90, 170]);
    expect(only?.[5]).toBe(0.5);
  });

  it('marks a cell with nothing measurable as fully excluded', () => {
    const data = pixels(1, 1, () => [250, 250, 250]);

    const [only] = measureGrid(data, 1, { x: 0, y: 0, width: 1, height: 1 }, 1, 1, 'region').cells;

    expect(only).toEqual([0, 0, 0, 0, 0, 1]);
  });

  it('only reads pixels inside the rectangle', () => {
    const data = pixels(4, 4, (x, y) => (x >= 2 && y >= 2 ? [90, 90, 90] : [0, 0, 0]));

    const result = measureGrid(data, 4, { x: 2, y: 2, width: 2, height: 2 }, 1, 1, 'white');

    expect(result.cells[0]?.slice(0, 3)).toEqual([90, 90, 90]);
  });
});
