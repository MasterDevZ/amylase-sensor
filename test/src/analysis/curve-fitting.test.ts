import {
  bestFit,
  detectionLimits,
  evaluate,
  findMostLinearRange,
  fitLinear,
  fitLogistic4,
  fitMichaelisMenten,
  invert,
  type Point,
} from '../../../src/analysis/curve-fitting';
import { buildReferenceCurves } from '../../../src/reference/reference-curves';

const line = (slope: number, intercept: number, xs: readonly number[]): Point[] =>
  xs.map((x) => ({ x, y: intercept + slope * x }));

describe('curve fitting', () => {
  it('fits an exact straight line', () => {
    const fit = fitLinear(line(2, 1, [0, 1, 2, 3, 4]));

    expect(fit.slope).toBeCloseTo(2, 10);
    expect(fit.intercept).toBeCloseTo(1, 10);
    expect(fit.stats.rSquared).toBeCloseTo(1, 10);
    expect(invert(fit, 5)).toBeCloseTo(2, 10);
    expect(invert(fit, 100)).toBeUndefined();
  });

  it('recovers a known sigmoid and inverts it inside its range only', () => {
    const truth = { bottom: 0.05, top: 1.6, midpoint: 1.0, hill: 3 };
    const points = Array.from({ length: 21 }, (_, i) => {
      const x = i / 10;
      return {
        x,
        y:
          x === 0
            ? truth.bottom
            : truth.top + (truth.bottom - truth.top) / (1 + (x / truth.midpoint) ** truth.hill),
      };
    });

    const fit = fitLogistic4(points);

    expect(fit.midpoint).toBeCloseTo(1, 3);
    expect(fit.hill).toBeCloseTo(3, 2);
    expect(fit.stats.rSquared).toBeGreaterThan(0.99999);
    expect(invert(fit, evaluate(fit, 0.8))).toBeCloseTo(0.8, 3);
    expect(invert(fit, 5)).toBeUndefined();
  });

  it('chooses the sigmoid for S-shaped data and the line for straight data', () => {
    const sigmoid = buildReferenceCurves().find((curve) => curve.id === 'amylase-triplicate');

    expect(bestFit(sigmoid?.points ?? []).model).toBe('logistic4');
    expect(bestFit(line(1, 0, [0, 1, 2, 3, 4, 5, 6])).model).toBe('linear');
    expect(bestFit(line(1, 0, [0, 1, 2])).model).toBe('linear');
  });

  it('inverts Michaelis-Menten fits below Vmax only', () => {
    const fit = fitMichaelisMenten([0, 0.5, 1, 2, 4].map((x) => ({ x, y: (2 * x) / (1 + x) })));

    expect(fit.vmax).toBeCloseTo(2, 4);
    expect(fit.km).toBeCloseTo(1, 4);
    expect(invert(fit, 1)).toBeCloseTo(1, 4);
    expect(invert(fit, 3)).toBeUndefined();
  });

  it('finds the most linear range and its detection limits', () => {
    const points = [...line(1, 0, [0, 1, 2, 3, 4, 5, 6]), { x: 7, y: 6.1 }, { x: 8, y: 6.2 }];

    const range = findMostLinearRange(points);

    expect(range?.stats.xMin).toBe(0);
    expect(range?.stats.n).toBeGreaterThanOrEqual(7);
    expect(range === undefined ? undefined : detectionLimits(range).lod).toBeGreaterThanOrEqual(0);
    expect(findMostLinearRange(line(-1, 0, [0, 1, 2, 3, 4, 5]))).toBeUndefined();
  });
});

describe('reference curves (extracted from the reference graphs)', () => {
  const curves = buildReferenceCurves();
  const byId = (id: string) => curves.find((curve) => curve.id === id);

  it("reproduces Origin's Michaelis-Menten fit of the starch data", () => {
    const fit = byId('starch')?.fit;

    expect(fit?.model).toBe('michaelisMenten');
    if (fit?.model === 'michaelisMenten') {
      expect(fit.vmax).toBeCloseTo(1.30278, 2);
      expect(fit.km).toBeCloseTo(0.60236, 2);
      expect(fit.stats.rSquared).toBeCloseTo(0.99993, 4);
    }
  });

  it('describes the amylase triplicate as a sigmoid with a usable linear range', () => {
    const amylase = byId('amylase-triplicate');

    expect(amylase?.fit.model).toBe('logistic4');
    expect(amylase?.fit.stats.rSquared).toBeGreaterThan(0.99);
    expect(amylase?.linearRange?.stats.xMin).toBeCloseTo(0.2, 5);
    expect(amylase?.linearRange?.stats.xMax).toBeCloseTo(1.8, 5);
    expect(amylase?.limits?.lod).toBeCloseTo(0.12, 1);
    expect(amylase?.errorBars).toHaveLength(21);
  });

  it('keeps the chosen starch and Benedict values from the reference document', () => {
    expect(byId('starch')?.chosenX).toBe(1.8);
    expect(byId('benedicts')?.chosenX).toBe(175);
    expect(byId('amylase-single')?.fit.stats.rSquared).toBeGreaterThan(0.97);
  });
});
