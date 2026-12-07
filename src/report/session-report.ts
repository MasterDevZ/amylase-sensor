import { rgb, type Color } from 'pdf-lib';
import { formatSeparation, type BlankComparison } from '../analysis/blank-comparison';
import { toHex } from '../analysis/color';
import { evaluate, type CurveFit } from '../analysis/curve-fitting';
import type { RegionMeasurement } from '../analysis/region-analysis';
import type { CheckStatus, QualityIssue, Rgb } from '../analysis/types';
import type { WhiteCalibration } from '../analysis/white-calibration';
import type { ReferenceCurve } from '../reference/reference-curves';
import { deviceTypeOf } from '../security/device-access';
import { displayNumber, experimentNumber } from '../sessions/experiment-number';
import type { ReportBuilder, SessionReportInput } from '../sessions/session-service';
import type { PhotoRecord } from '../sessions/types';
import { drawChart } from './chart';
import { CONTENT_WIDTH, COLORS, PdfLayout, type Tone } from './pdf-layout';

export const RESEARCH_LABEL = 'Research measurement - not a medical diagnosis.';

const PHOTO_HEIGHT = 220;
/** Room a section heading keeps below it for the photo block that follows. */
const PHOTO_BLOCK = PHOTO_HEIGHT + 40;

const number = (value: number, digits = 2): string =>
  Number.isFinite(value) ? value.toFixed(digits) : '-';

const triple = ({ r, g, b }: Rgb, digits = 1): string =>
  `${number(r, digits)}, ${number(g, digits)}, ${number(b, digits)}`;

const pdfColor = ({ r, g, b }: Rgb): Color => {
  const channel = (value: number): number => Math.min(Math.max(value, 0), 255) / 255;
  return rgb(channel(r), channel(g), channel(b));
};

const STATUS_TEXT: Readonly<Record<CheckStatus, string>> = {
  pass: 'Pass',
  warn: 'Pass with warnings',
  fail: 'Failed',
};

const STATUS_TONE: Readonly<Record<CheckStatus, Tone>> = {
  pass: 'pass',
  warn: 'warn',
  fail: 'fail',
};

const STATUS_INK: Readonly<Record<CheckStatus, Color>> = {
  pass: COLORS.pass,
  warn: COLORS.warn,
  fail: COLORS.fail,
};

const dilutionText = (dilutionFactor: number | undefined): string =>
  dilutionFactor === undefined ? 'Pending model' : `1:${number(dilutionFactor, 0)}`;

const formatter = (timeZone: string) => {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    dateStyle: 'medium',
    timeStyle: 'medium',
  });
  return (value: string | Date): string => `${format.format(new Date(value))} (${timeZone})`;
};

const describeFit = (fit: CurveFit): string => {
  switch (fit.model) {
    case 'linear':
      return `Straight line: y = ${number(fit.slope, 4)}x + ${number(fit.intercept, 4)}, R² = ${number(fit.stats.rSquared, 4)}`;
    case 'logistic4':
      return `S-curve (4-parameter logistic): bottom ${number(fit.bottom, 3)}, top ${number(fit.top, 3)}, midpoint ${number(fit.midpoint, 3)}, Hill slope ${number(fit.hill, 2)}, R² = ${number(fit.stats.rSquared, 4)}`;
    case 'michaelisMenten':
      return `Michaelis-Menten: Vmax ${number(fit.vmax, 4)}, Km ${number(fit.km, 4)}, R² = ${number(fit.stats.rSquared, 5)}`;
  }
};

const issueLines = (issues: readonly QualityIssue[]): string =>
  issues.length === 0
    ? 'None'
    : issues
        .map((issue) => `${issue.severity === 'fail' ? 'FAILED' : 'Warning'}: ${issue.message}`)
        .join('\n');

const photoCaption = (photo: PhotoRecord, when: (value: string) => string): string =>
  `Photo ${displayNumber(photo.photoId, 6)} - ${photo.file.name} (${photo.file.source}), ${when(photo.createdAt)}`;

/** Builds the downloadable end-of-session PDF. */
export class PdfSessionReportBuilder implements ReportBuilder {
  constructor(private readonly referenceCurves: () => readonly ReferenceCurve[]) {}

  async build({
    session,
    photos,
    previews,
    generatedAt,
    fileRetentionDays,
  }: SessionReportInput): Promise<Uint8Array> {
    const number8 = experimentNumber(session.sessionId);
    const layout = await PdfLayout.create({
      title: `Amylase Sensor experiment No. ${number8}`,
      subject: 'Smartphone colorimetric amylase measurement',
      footer: `Amylase Sensor - experiment No. ${number8} - ${RESEARCH_LABEL}`,
      createdAt: generatedAt,
    });
    const when = formatter(session.timeZone);
    const find = (id: string | undefined) =>
      photos.find((photo) => photo.photoId === id && photo.quarantined !== true);
    const white = find(session.whitePhotoId);
    const blank = find(session.blankPhotoId);
    const samples = photos.filter(
      (photo) => photo.kind === 'sample' && !photo.replaced && photo.quarantined !== true,
    );

    const photoWithDetails = async (photo: PhotoRecord, details: () => void): Promise<void> => {
      const bytes = previews.get(photo.photoId);
      const image =
        bytes === undefined ? undefined : await layout.embedJpeg(bytes).catch(() => undefined);
      if (image === undefined) {
        layout.text(
          bytes === undefined ? '(Photo not available.)' : '(Photo could not be shown.)',
          { color: COLORS.muted, size: 9 },
        );
        details();
        return;
      }
      layout.imageBeside(
        image,
        { maxWidth: CONTENT_WIDTH * 0.4, maxHeight: PHOTO_HEIGHT },
        photoCaption(photo, when),
        details,
      );
    };

    const ended = session.finishedAt ?? session.expiresAt;
    const minutes = Math.max(
      0,
      Math.round((Date.parse(ended) - Date.parse(session.startedAt)) / 60_000),
    );
    layout.banner(
      'Experiment report',
      `Experiment No. ${number8}`,
      `${session.username} · started ${when(session.startedAt)}`,
    );
    layout.callout(RESEARCH_LABEL, 'warn', { bold: true });
    layout.spacer(4);
    layout.statCards([
      { value: String(samples.length), label: 'Samples measured' },
      {
        value: white?.white === undefined ? 'Not done' : STATUS_TEXT[white.white.status],
        label: 'White calibration',
        tone: white?.white === undefined ? 'fail' : STATUS_TONE[white.white.status],
      },
      {
        value:
          blank?.measurement === undefined ? 'Not done' : STATUS_TEXT[blank.measurement.status],
        label: 'Blank',
        tone: blank?.measurement === undefined ? 'fail' : STATUS_TONE[blank.measurement.status],
      },
      { value: `${String(minutes)} min`, label: 'Duration', tone: 'info' },
    ]);

    const tubes = [
      ...(blank?.measurement === undefined ? [] : [{ label: 'Blank', rgb: blank.measurement.raw }]),
      ...samples.flatMap((sample) =>
        sample.measurement === undefined
          ? []
          : [{ label: sample.sample?.label ?? 'Sample', rgb: sample.measurement.raw }],
      ),
    ];
    if (tubes.length > 0) {
      layout.heading('Measured colours', 2, 120);
      layout.tubes(
        tubes.map((tube) => ({
          label: tube.label,
          sublabel: toHex(tube.rgb).toUpperCase(),
          color: pdfColor(tube.rgb),
        })),
      );
      layout.text(
        'Average colours measured in each photo, as photographed. White-corrected values are used for the comparisons below.',
        { size: 8, color: COLORS.muted },
      );
    }

    layout.heading('Experiment details');
    const quarantinedCount = photos.filter((photo) => photo.quarantined === true).length;
    layout.keyValues([
      ['Experiment No.', number8],
      ['User', session.username],
      ['Started', when(session.startedAt)],
      [
        'Ended',
        session.finishedAt === undefined
          ? `Not finished (time limit ${when(session.expiresAt)})`
          : when(session.finishedAt),
      ],
      ['Report generated', when(generatedAt)],
      ['Device', deviceTypeOf(session.userAgent)],
      [
        'Photos',
        `${String(photos.length)} recorded (${String(samples.length)} sample${samples.length === 1 ? '' : 's'}${quarantinedCount > 0 ? `, ${String(quarantinedCount)} rejected as unsafe` : ''})`,
      ],
    ]);

    layout.heading('Summary of samples');
    if (samples.length === 0) {
      layout.text('No samples were recorded in this experiment.');
    } else {
      layout.table(
        [
          '#',
          'Sample',
          'Dilution',
          'Corrected colour (R, G, B)',
          'Best measure',
          'Change vs blank',
          'Separation',
          'Quality',
        ],
        samples.map((sample) => {
          const best = sample.comparison?.measures[0];
          return [
            String(sample.sample?.sequence ?? ''),
            sample.sample?.label ?? '',
            dilutionText(sample.sample?.dilutionFactor),
            sample.measurement === undefined ? '-' : triple(sample.measurement.corrected, 0),
            best?.label ?? '-',
            best === undefined ? '-' : `${number(best.change)}${best.unit}`,
            best === undefined ? '-' : formatSeparation(best.separation),
            sample.measurement === undefined ? '-' : STATUS_TEXT[sample.measurement.status],
          ];
        }),
        [0.04, 0.14, 0.1, 0.17, 0.15, 0.12, 0.12, 0.16],
        {
          cellColor: (row, column) => {
            const status = samples[row]?.measurement?.status;
            return column === 7 && status !== undefined ? STATUS_INK[status] : undefined;
          },
        },
      );
    }

    layout.callout(
      `Photos and this PDF are retained in storage for ${String(fileRetentionDays)} days from the experiment date.`,
      'info',
    );

    layout.heading('How colour is measured', 2, 80);
    layout.text(
      [
        'White calibration: the white paper photo is divided into a 12 x 12 grid. Cells that are glare-clipped or far out of agreement with the rest are discarded using robust statistics (median and median absolute deviation); the remaining cells are averaged. Each colour channel is then scaled so this white becomes 255, 255, 255, and the same scaling is applied to the blank and every sample.',
        'Sample photos: the selected box inside the liquid is divided into a 6 x 6 grid. Glare (near-white) and black pixels are ignored, and edge or outlier cells are discarded before averaging.',
        'Channel responses: in addition to direct colour channels, the report evaluates 255 - I, I(blank) - I, and absorbance-style log10(I(blank) / I) (Abughrin et al., 2022).',
      ].join('\n'),
      { size: 9 },
    );

    layout.heading('1. White calibration (reference: 255, 255, 255)', 2, PHOTO_BLOCK);
    const calibration = white?.white;
    if (white === undefined || calibration === undefined) {
      layout.text('No white calibration was recorded.');
    } else {
      await photoWithDetails(white, () => {
        this.whiteDetails(layout, calibration);
      });
    }

    layout.heading('2. Blank', 2, PHOTO_BLOCK);
    const blankMeasurement = blank?.measurement;
    if (blank === undefined || blankMeasurement === undefined) {
      layout.text('No blank was recorded.');
    } else {
      await photoWithDetails(blank, () => {
        this.regionDetails(layout, blankMeasurement);
        layout.text(
          `Compared against: white calibration photo ${white === undefined ? '-' : displayNumber(white.photoId, 6)}`,
          { size: 9, color: COLORS.muted },
        );
      });
    }

    for (const sample of samples) {
      layout.newPage();
      layout.heading(
        `${String(sample.sample?.sequence ?? 0)}. Sample: ${sample.sample?.label ?? ''}`,
        2,
        PHOTO_BLOCK,
      );
      await photoWithDetails(sample, () => {
        layout.keyValues([
          ['Dilution', dilutionText(sample.sample?.dilutionFactor)],
          [
            'Notes',
            sample.sample?.notes === undefined || sample.sample.notes === ''
              ? '-'
              : sample.sample.notes,
          ],
          [
            'Compared against',
            `White photo ${sample.comparedWith === undefined ? '-' : displayNumber(sample.comparedWith.whitePhotoId, 6)}, Blank photo ${sample.comparedWith?.blankPhotoId === undefined ? '-' : displayNumber(sample.comparedWith.blankPhotoId, 6)}`,
          ],
        ]);
        if (sample.measurement !== undefined) {
          layout.swatches([
            {
              label: `Blank ${triple(blankMeasurement?.corrected ?? { r: 0, g: 0, b: 0 }, 0)}`,
              color: pdfColor(blankMeasurement?.corrected ?? { r: 0, g: 0, b: 0 }),
            },
            {
              label: `Sample ${triple(sample.measurement.corrected, 0)}`,
              color: pdfColor(sample.measurement.corrected),
            },
          ]);
          this.regionDetails(layout, sample.measurement);
        }
      });

      if (sample.comparison !== undefined) {
        this.comparisonDetails(layout, sample.comparison);
      }
    }

    layout.newPage();
    layout.heading('Appendix A: reference curves (spectrophotometer)');
    layout.text(
      'These curves are fitted from the laboratory spectrophotometer data in Reference Doc. They measure optical density (OD) rather than phone camera pixel values, so they are shown for comparison only.',
      { size: 9 },
    );
    for (const curve of this.referenceCurves()) {
      this.referenceChart(layout, curve);
    }

    layout.newPage();
    layout.heading('Appendix B: photo record');
    const photoStatus = (photo: PhotoRecord): string => {
      if (photo.quarantined === true) return 'Rejected (unsafe)';
      if (photo.replaced) return 'Retaken';
      return photo.measurementSource === 'server-recomputed'
        ? 'Used (server-verified)'
        : 'Used (client-measured)';
    };
    layout.table(
      ['Photo', 'Type', 'Taken', 'File', 'Source', 'Status'],
      photos.map((photo) => [
        displayNumber(photo.photoId, 6),
        photo.kind,
        when(photo.createdAt),
        photo.file.name,
        photo.file.source,
        photoStatus(photo),
      ]),
      [0.11, 0.1, 0.27, 0.22, 0.12, 0.18],
      {
        cellColor: (row, column) => {
          const photo = photos[row];
          if (column !== 5 || photo === undefined) {
            return undefined;
          }
          return photo.quarantined === true
            ? COLORS.fail
            : photo.replaced
              ? COLORS.muted
              : COLORS.pass;
        },
      },
    );

    return layout.save();
  }

  private whiteDetails(layout: PdfLayout, white: WhiteCalibration): void {
    layout.swatches([
      {
        label: `Measured white ${triple(white.measuredWhite, 0)}`,
        color: pdfColor(white.measuredWhite),
      },
      { label: 'Target 255, 255, 255', color: pdfColor(white.target) },
    ]);
    layout.keyValues([
      ['Result', STATUS_TEXT[white.status], STATUS_TONE[white.status]],
      ['Measured white (R, G, B)', triple(white.measuredWhite, 2)],
      ['Correction gains (R, G, B)', triple(white.gains, 4)],
      ['Grid cells used', `${String(white.cellsUsed)} of ${String(white.cellsTotal)}`],
      ['Brightness spread', `${number(white.brightnessSpreadPercent, 1)}%`],
      ['Overexposed cells', `${number(white.clippedCellPercent, 1)}%`],
      ['Checks', issueLines(white.issues)],
    ]);
  }

  private regionDetails(layout: PdfLayout, measurement: RegionMeasurement): void {
    layout.keyValues([
      ['Result', STATUS_TEXT[measurement.status], STATUS_TONE[measurement.status]],
      ['Raw colour (R, G, B)', triple(measurement.raw, 2)],
      ['White-corrected (R, G, B)', triple(measurement.corrected, 2)],
      [
        'HSV',
        `hue ${number(measurement.hsv.h, 1)}°, saturation ${number(measurement.hsv.s, 1)}%, value ${number(measurement.hsv.v, 1)}%`,
      ],
      [
        'CIE L*a*b*',
        `${number(measurement.lab.l)}, ${number(measurement.lab.a)}, ${number(measurement.lab.b)}`,
      ],
      ['Grid cells used', `${String(measurement.cellsUsed)} of ${String(measurement.cellsTotal)}`],
      ['Checks', issueLines(measurement.issues)],
    ]);
  }

  private comparisonDetails(layout: PdfLayout, comparison: BlankComparison): void {
    layout.heading('Best-fit comparison with the blank', 3);
    layout.table(
      ['Rank', 'Measure', 'Blank', 'Sample', 'Change', 'Separation'],
      comparison.measures.map((measure, index) => [
        String(index + 1),
        measure.label,
        `${number(measure.blank)}${measure.unit}`,
        `${number(measure.sample)}${measure.unit}`,
        `${number(measure.change)}${measure.unit}`,
        formatSeparation(measure.separation),
      ]),
      [0.07, 0.33, 0.15, 0.15, 0.15, 0.15],
      { highlightRow: 0 },
    );

    const channels = comparison.measures.filter((measure) => measure.responses !== undefined);
    layout.heading('Channel responses', 3, 80);
    layout.table(
      ['Channel', '255 - I', 'I(blank) - I', 'log10(I(blank) / I)'],
      channels.map((measure) => [
        measure.label,
        number(measure.responses?.inverted ?? Number.NaN),
        number(measure.responses?.difference ?? Number.NaN),
        number(measure.responses?.absorbance ?? Number.NaN, 4),
      ]),
      [0.3, 0.2, 0.2, 0.3],
    );
  }

  private referenceChart(layout: PdfLayout, curve: ReferenceCurve): void {
    layout.heading(curve.title, 3, 200);
    const top = layout.reserve(190);
    const fit = curve.fit;
    const range = curve.linearRange;
    drawChart(
      layout.currentPage,
      layout.fonts.regular,
      { x: 48, y: top - 185, width: CONTENT_WIDTH * 0.62, height: 180 },
      {
        xLabel: curve.xLabel,
        yLabel: curve.yLabel,
        points: curve.points,
        ...(curve.errorBars === undefined ? {} : { errorBars: curve.errorBars }),
        curve: (x) => evaluate(fit, x),
        ...(range === undefined
          ? {}
          : {
              highlight: {
                from: range.stats.xMin,
                to: range.stats.xMax,
                fn: (x: number) => evaluate(range, x),
              },
            }),
        ...(curve.chosenX === undefined ? {} : { markerX: curve.chosenX }),
      },
    );

    const notes = [
      describeFit(fit),
      range === undefined
        ? ''
        : `Most linear range ${number(range.stats.xMin, 1)}-${number(range.stats.xMax, 1)}: ${describeFit(range)}`,
      curve.limits === undefined
        ? ''
        : `LOD ${number(curve.limits.lod, 3)}, LOQ ${number(curve.limits.loq, 3)} (3 and 10 x SE(intercept) / slope)`,
      curve.note,
      curve.chosenX === undefined ? '' : `Chosen value: ${String(curve.chosenX)} (dashed red line)`,
    ].filter((line) => line !== '');
    layout.text(notes.join('\n'), { size: 8 });
  }
}
