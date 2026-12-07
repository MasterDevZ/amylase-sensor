import { mean } from './stats';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface FitStats {
  readonly rSquared: number;
  readonly adjustedRSquared: number;
  readonly n: number;
  readonly xMin: number;
  readonly xMax: number;
}

export interface LinearFit {
  readonly model: 'linear';
  readonly slope: number;
  readonly intercept: number;
  readonly interceptStdError: number;
  readonly stats: FitStats;
}

/** Four-parameter logistic (sigmoid): y = top + (bottom - top) / (1 + (x / midpoint)^hill). */
export interface LogisticFit {
  readonly model: 'logistic4';
  readonly bottom: number;
  readonly top: number;
  readonly midpoint: number;
  readonly hill: number;
  readonly stats: FitStats;
}

export interface MichaelisMentenFit {
  readonly model: 'michaelisMenten';
  readonly vmax: number;
  readonly km: number;
  readonly stats: FitStats;
}

export type CurveFit = LinearFit | LogisticFit | MichaelisMentenFit;

type Model = (x: number, parameters: readonly number[]) => number;

const logistic: Model = (x, [bottom = 0, top = 0, midpoint = 1, hill = 1]) =>
  top + (bottom - top) / (1 + (x / midpoint) ** hill);

const michaelisMenten: Model = (x, [vmax = 0, km = 1]) => (vmax * x) / (km + x);

export const evaluate = (fit: CurveFit, x: number): number => {
  switch (fit.model) {
    case 'linear':
      return fit.intercept + fit.slope * x;
    case 'logistic4':
      return logistic(x, [fit.bottom, fit.top, fit.midpoint, fit.hill]);
    case 'michaelisMenten':
      return michaelisMenten(x, [fit.vmax, fit.km]);
  }
};

const fitStats = (
  points: readonly Point[],
  predict: (x: number) => number,
  parameters: number,
): FitStats => {
  const average = mean(points.map((point) => point.y));
  const residual = points.reduce((sum, point) => sum + (point.y - predict(point.x)) ** 2, 0);
  const total = points.reduce((sum, point) => sum + (point.y - average) ** 2, 0);
  const rSquared = total > 0 ? 1 - residual / total : 0;
  const n = points.length;
  return {
    rSquared,
    adjustedRSquared: n > parameters ? 1 - ((1 - rSquared) * (n - 1)) / (n - parameters) : rSquared,
    n,
    xMin: Math.min(...points.map((point) => point.x)),
    xMax: Math.max(...points.map((point) => point.x)),
  };
};

/** Solves A x = b by Gauss-Jordan elimination with partial pivoting. */
const solve = (
  matrix: readonly (readonly number[])[],
  vector: readonly number[],
): number[] | undefined => {
  const size = vector.length;
  const rows = matrix.map((row, index) => [...row, vector[index] ?? 0]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(rows[row]?.[column] ?? 0) > Math.abs(rows[pivot]?.[column] ?? 0)) {
        pivot = row;
      }
    }
    const pivotRow = rows[pivot];
    const currentRow = rows[column];
    if (pivotRow === undefined || currentRow === undefined) {
      return undefined;
    }
    rows[column] = pivotRow;
    rows[pivot] = currentRow;
    const divisor = pivotRow[column] ?? 0;
    if (Math.abs(divisor) < 1e-15) {
      return undefined;
    }
    for (let row = 0; row < size; row += 1) {
      const target = rows[row];
      if (row === column || target === undefined) {
        continue;
      }
      const factor = (target[column] ?? 0) / divisor;
      rows[row] = target.map((value, index) => value - factor * (pivotRow[index] ?? 0));
    }
  }
  return rows.map((row, index) => (row[size] ?? 0) / (row[index] ?? 1));
};

const sumOfSquares = (
  model: Model,
  parameters: readonly number[],
  points: readonly Point[],
): number => points.reduce((sum, point) => sum + (point.y - model(point.x, parameters)) ** 2, 0);

/** Damped least squares (Levenberg-Marquardt) with a numeric Jacobian. */
const levenbergMarquardt = (
  model: Model,
  initial: readonly number[],
  points: readonly Point[],
): number[] => {
  let parameters = [...initial];
  let current = sumOfSquares(model, parameters, points);
  let damping = 1e-3;
  for (let iteration = 0; iteration < 500; iteration += 1) {
    const jacobian = points.map((point) => {
      const base = model(point.x, parameters);
      return parameters.map((value, index) => {
        const step = 1e-6 * Math.max(1, Math.abs(value));
        const shifted = parameters.map((p, i) => (i === index ? p + step : p));
        return (model(point.x, shifted) - base) / step;
      });
    });
    const residuals = points.map((point) => point.y - model(point.x, parameters));
    const normal = parameters.map((_, a) =>
      parameters.map((_, b) =>
        jacobian.reduce((sum, row) => sum + (row[a] ?? 0) * (row[b] ?? 0), 0),
      ),
    );
    const gradient = parameters.map((_, a) =>
      jacobian.reduce((sum, row, index) => sum + (row[a] ?? 0) * (residuals[index] ?? 0), 0),
    );
    let improved = false;
    while (!improved && damping < 1e12) {
      const damped = normal.map((row, a) =>
        row.map((value, b) => (a === b ? value * (1 + damping) : value)),
      );
      const step = solve(damped, gradient);
      const trial =
        step === undefined
          ? parameters
          : parameters.map((value, index) => value + (step[index] ?? 0));
      const value = sumOfSquares(model, trial, points);
      if (step !== undefined && value < current) {
        const largestStep = Math.max(...step.map(Math.abs));
        parameters = trial;
        current = value;
        damping /= 10;
        improved = true;
        if (largestStep < 1e-10) {
          return parameters;
        }
      } else {
        damping *= 10;
      }
    }
    if (!improved) {
      break;
    }
  }
  return parameters;
};

export const fitLinear = (points: readonly Point[]): LinearFit => {
  const n = points.length;
  const meanX = mean(points.map((point) => point.x));
  const meanY = mean(points.map((point) => point.y));
  const sxx = points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0);
  const sxy = points.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0);
  const slope = sxx > 0 ? sxy / sxx : 0;
  const intercept = meanY - slope * meanX;
  const residual = points.reduce(
    (sum, point) => sum + (point.y - intercept - slope * point.x) ** 2,
    0,
  );
  const residualSd = n > 2 ? Math.sqrt(residual / (n - 2)) : 0;
  return {
    model: 'linear',
    slope,
    intercept,
    interceptStdError: sxx > 0 ? residualSd * Math.sqrt(1 / n + (meanX * meanX) / sxx) : 0,
    stats: fitStats(points, (x) => intercept + slope * x, 2),
  };
};

export const fitLogistic4 = (points: readonly Point[]): LogisticFit => {
  const ys = points.map((point) => point.y);
  const bottom = Math.min(...ys);
  const top = Math.max(...ys);
  const half = (bottom + top) / 2;
  const nearestToHalf = [...points].sort((a, b) => Math.abs(a.y - half) - Math.abs(b.y - half))[0];
  const guessX = nearestToHalf?.x ?? 0;
  const midpointGuess = guessX > 0 ? guessX : 1;
  const [fittedBottom = bottom, fittedTop = top, midpoint = midpointGuess, hill = 4] =
    levenbergMarquardt(logistic, [bottom, top, midpointGuess, 4], points);
  const parameters = [fittedBottom, fittedTop, midpoint, hill];
  return {
    model: 'logistic4',
    bottom: fittedBottom,
    top: fittedTop,
    midpoint,
    hill,
    stats: fitStats(points, (x) => logistic(x, parameters), 4),
  };
};

export const fitMichaelisMenten = (points: readonly Point[]): MichaelisMentenFit => {
  const top = Math.max(...points.map((point) => point.y));
  const xMid = points.find((point) => point.y > top / 2)?.x ?? 1;
  const [vmax = top, km = xMid] = levenbergMarquardt(michaelisMenten, [top * 1.2, xMid], points);
  return {
    model: 'michaelisMenten',
    vmax,
    km,
    stats: fitStats(points, (x) => michaelisMenten(x, [vmax, km]), 2),
  };
};

export interface LinearRangeOptions {
  readonly minPoints: number;
  readonly minRSquared: number;
}

/** The widest run of consecutive points (sorted by x) that a rising straight line fits well. */
export const findMostLinearRange = (
  points: readonly Point[],
  { minPoints, minRSquared }: LinearRangeOptions = { minPoints: 6, minRSquared: 0.98 },
): LinearFit | undefined => {
  const sorted = [...points].sort((a, b) => a.x - b.x);
  let best: LinearFit | undefined;
  for (let start = 0; start < sorted.length; start += 1) {
    for (let end = start + minPoints; end <= sorted.length; end += 1) {
      const fit = fitLinear(sorted.slice(start, end));
      const better =
        best === undefined ||
        fit.stats.n > best.stats.n ||
        (fit.stats.n === best.stats.n && fit.stats.rSquared > best.stats.rSquared);
      if (fit.slope > 0 && fit.stats.rSquared >= minRSquared && better) {
        best = fit;
      }
    }
  }
  return best;
};

export const detectionLimits = (
  fit: LinearFit,
): { readonly lod: number; readonly loq: number } => ({
  lod: fit.slope > 0 ? (3 * fit.interceptStdError) / fit.slope : 0,
  loq: fit.slope > 0 ? (10 * fit.interceptStdError) / fit.slope : 0,
});

export const bestFit = (points: readonly Point[]): CurveFit => {
  const linear = fitLinear(points);
  if (points.length < 6) {
    return linear;
  }
  const sigmoid = fitLogistic4(points);
  return sigmoid.stats.adjustedRSquared > linear.stats.adjustedRSquared ? sigmoid : linear;
};

/** Concentration for a response, or undefined when the response falls outside the fitted range. */
export const invert = (fit: CurveFit, response: number): number | undefined => {
  let x: number;
  switch (fit.model) {
    case 'linear':
      x = fit.slope === 0 ? Number.NaN : (response - fit.intercept) / fit.slope;
      break;
    case 'logistic4': {
      const ratio = (fit.bottom - fit.top) / (response - fit.top) - 1;
      x = ratio > 0 ? fit.midpoint * ratio ** (1 / fit.hill) : Number.NaN;
      break;
    }
    case 'michaelisMenten':
      x = response < fit.vmax ? (fit.km * response) / (fit.vmax - response) : Number.NaN;
      break;
  }
  return Number.isFinite(x) && x >= fit.stats.xMin && x <= fit.stats.xMax ? x : undefined;
};
