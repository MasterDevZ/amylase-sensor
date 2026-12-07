import referenceData from '../../Reference Doc/reference-data.json';
import {
  detectionLimits,
  findMostLinearRange,
  fitLogistic4,
  fitMichaelisMenten,
  type CurveFit,
  type LinearFit,
  type Point,
} from '../analysis/curve-fitting';
import { mean, sampleStandardDeviation } from '../analysis/stats';

/** Spectrophotometer data extracted from the reference graphs, with fits recomputed by this app. */
export interface ReferenceCurve {
  readonly id: string;
  readonly title: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly source: string;
  readonly points: readonly Point[];
  readonly errorBars?: readonly number[];
  readonly fit: CurveFit;
  readonly linearRange?: LinearFit;
  readonly limits?: { readonly lod: number; readonly loq: number };
  readonly chosenX?: number;
  readonly note: string;
}

const ABSORBANCE = 'Absorbance (OD)';

const toPoints = (xs: readonly number[], ys: readonly number[]): Point[] =>
  xs.map((x, index) => ({ x, y: ys[index] ?? 0 }));

export const buildReferenceCurves = (): readonly ReferenceCurve[] => {
  const { starchOptimisation, benedictsOptimisation, amylaseSingleRun, amylaseTriplicate } =
    referenceData.datasets;

  const replicates = Object.values(amylaseTriplicate.sets) as readonly (readonly number[])[];
  const columns = amylaseTriplicate.x.map((_, colIndex) =>
    replicates.map((set) => set[colIndex] ?? 0),
  );
  const meanPoints = toPoints(amylaseTriplicate.x, columns.map(mean));
  const linearRange = findMostLinearRange(meanPoints);

  const starch = toPoints(starchOptimisation.x, starchOptimisation.absorbance);
  const benedicts = toPoints(benedictsOptimisation.x, benedictsOptimisation.absorbance);
  const singleRun = toPoints(amylaseSingleRun.x, amylaseSingleRun.absorbance);

  return [
    {
      id: 'amylase-triplicate',
      title: 'Amylase standard curve (spectrophotometer, mean of 3 runs)',
      xLabel: 'Amylase (U/mL)',
      yLabel: ABSORBANCE,
      source: amylaseTriplicate.images.join(', '),
      points: meanPoints,
      errorBars: columns.map(sampleStandardDeviation),
      fit: fitLogistic4(meanPoints),
      linearRange,
      limits: linearRange === undefined ? undefined : detectionLimits(linearRange),
      note: amylaseTriplicate.note,
    },
    {
      id: 'amylase-single',
      title: 'Amylase, single run (spectrophotometer)',
      xLabel: 'Amylase (U/mL)',
      yLabel: ABSORBANCE,
      source: amylaseSingleRun.images.join(', '),
      points: singleRun,
      fit: fitLogistic4(singleRun),
      note: amylaseSingleRun.note,
    },
    {
      id: 'starch',
      title: 'Starch optimisation',
      xLabel: 'Starch (%)',
      yLabel: ABSORBANCE,
      source: starchOptimisation.images.join(', '),
      points: starch,
      fit: fitMichaelisMenten(starch),
      chosenX: starchOptimisation.chosenValue,
      note: starchOptimisation.note,
    },
    {
      id: 'benedicts',
      title: "Benedict's reagent optimisation",
      xLabel: "Benedict's reagent (quantity)",
      yLabel: ABSORBANCE,
      source: benedictsOptimisation.images.join(', '),
      points: benedicts,
      fit: fitLogistic4(benedicts),
      chosenX: benedictsOptimisation.chosenValue,
      note: benedictsOptimisation.note,
    },
  ];
};
