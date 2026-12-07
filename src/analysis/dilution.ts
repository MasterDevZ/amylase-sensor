import type { RegionMeasurement } from './region-analysis';

/** Estimates a sample's dilution factor (e.g. 100 for 1:100) from its measured colour. */
export interface DilutionModel {
  estimate(measurement: RegionMeasurement): number | undefined;
}

/** Stand-in until the dilution model and its data are supplied: no estimate, shown as "pending". */
export const pendingDilutionModel: DilutionModel = {
  estimate: () => undefined,
};
