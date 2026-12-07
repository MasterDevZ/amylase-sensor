import { formatSeparation, type BlankComparison } from '../analysis/blank-comparison';
import { toHex } from '../analysis/color';
import type { RegionMeasurement } from '../analysis/region-analysis';
import type { CheckStatus, QualityIssue, Rgb } from '../analysis/types';
import type { WhiteCalibration } from '../analysis/white-calibration';
import { h } from './dom';
import { icon } from './icons';

const STATUS_LABEL: Readonly<Record<CheckStatus, string>> = {
  pass: 'Passed',
  warn: 'Passed with warnings',
  fail: 'Failed',
};

export const fixed = (value: number, digits = 1): string =>
  Number.isFinite(value) ? value.toFixed(digits) : '-';

export const rgbText = ({ r, g, b }: Rgb, digits = 0): string =>
  `${fixed(r, digits)}, ${fixed(g, digits)}, ${fixed(b, digits)}`;

export const statusBadge = (status: CheckStatus | undefined): HTMLElement =>
  status === undefined
    ? h('span', { class: 'badge' }, 'Not done')
    : h(
        'span',
        { class: `badge ${status}` },
        icon(status === 'pass' ? 'check' : 'alert'),
        STATUS_LABEL[status],
      );

const swatch = (color: Rgb, label: string): HTMLElement => {
  const chip = h('span', {});
  // Set through the CSSOM: the Content-Security-Policy blocks inline style attributes.
  chip.style.backgroundColor = toHex(color);
  return h('div', { class: 'swatch' }, chip, h('span', {}, label));
};

const issueList = (issues: readonly QualityIssue[]): HTMLElement | null =>
  issues.length === 0
    ? null
    : h(
        'ul',
        { class: 'issues' },
        ...issues.map((issue) => h('li', { class: issue.severity }, issue.message)),
      );

const table = (
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  bestRow = -1,
): HTMLElement =>
  h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, ...headers.map((header) => h('th', {}, header)))),
      h(
        'tbody',
        {},
        ...rows.map((row, index) =>
          h(
            'tr',
            { class: index === bestRow ? 'best' : undefined },
            ...row.map((cell) => h('td', {}, cell)),
          ),
        ),
      ),
    ),
  );

export const whiteResult = (white: WhiteCalibration): HTMLElement =>
  h(
    'div',
    {},
    h(
      'div',
      { class: 'swatches' },
      swatch(white.measuredWhite, `Measured ${rgbText(white.measuredWhite)}`),
      swatch(white.target, 'Target 255, 255, 255'),
    ),
    table(
      ['Measure', 'Value'],
      [
        ['Correction gains (R, G, B)', rgbText(white.gains, 3)],
        ['Grid boxes used', `${String(white.cellsUsed)} of ${String(white.cellsTotal)}`],
        ['Brightness spread', `${fixed(white.brightnessSpreadPercent)}%`],
        ['Overexposed boxes', `${fixed(white.clippedCellPercent)}%`],
      ],
    ),
    issueList(white.issues),
  );

export const regionResult = (measurement: RegionMeasurement): HTMLElement =>
  h(
    'div',
    {},
    h(
      'div',
      { class: 'swatches' },
      swatch(measurement.corrected, `Corrected ${rgbText(measurement.corrected)}`),
    ),
    table(
      ['Measure', 'Value'],
      [
        ['Raw colour (R, G, B)', rgbText(measurement.raw, 1)],
        ['Corrected (R, G, B)', rgbText(measurement.corrected, 1)],
        [
          'Hue / saturation / value',
          `${fixed(measurement.hsv.h)}° / ${fixed(measurement.hsv.s)}% / ${fixed(measurement.hsv.v)}%`,
        ],
        [
          'L* a* b*',
          `${fixed(measurement.lab.l)}, ${fixed(measurement.lab.a)}, ${fixed(measurement.lab.b)}`,
        ],
        [
          'Grid boxes used',
          `${String(measurement.cellsUsed)} of ${String(measurement.cellsTotal)}`,
        ],
      ],
    ),
    issueList(measurement.issues),
  );

export const comparisonResult = (comparison: BlankComparison): HTMLElement => {
  const best = comparison.measures[0];
  const channels = comparison.measures.filter((measure) => measure.responses !== undefined);
  return h(
    'div',
    {},
    best === undefined
      ? null
      : h(
          'p',
          {},
          h('strong', {}, `Best measure: ${best.label}`),
          ` - changed by ${fixed(best.change, 2)}${best.unit} from the blank (separation ${formatSeparation(best.separation)}).`,
        ),
    h(
      'details',
      {},
      h('summary', {}, 'All measures (best-fit ranking)'),
      table(
        ['#', 'Measure', 'Blank', 'Sample', 'Change', 'Separation'],
        comparison.measures.map((measure, index) => [
          String(index + 1),
          measure.label,
          `${fixed(measure.blank, 2)}${measure.unit}`,
          `${fixed(measure.sample, 2)}${measure.unit}`,
          `${fixed(measure.change, 2)}${measure.unit}`,
          formatSeparation(measure.separation),
        ]),
        0,
      ),
      table(
        ['Channel', '255 - I', 'I(blank) - I', 'log10(I(blank)/I)'],
        channels.map((measure) => [
          measure.label,
          fixed(measure.responses?.inverted ?? Number.NaN, 1),
          fixed(measure.responses?.difference ?? Number.NaN, 1),
          fixed(measure.responses?.absorbance ?? Number.NaN, 4),
        ]),
      ),
      h('p', { class: 'hint' }, comparison.basis),
    ),
  );
};
