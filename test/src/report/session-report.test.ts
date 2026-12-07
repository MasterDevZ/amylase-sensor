import { PDFDocument } from 'pdf-lib';
import { compareWithBlank } from '../../../src/analysis/blank-comparison';
import { measureRegion } from '../../../src/analysis/region-analysis';
import { calibrateWhite } from '../../../src/analysis/white-calibration';
import { buildReferenceCurves } from '../../../src/reference/reference-curves';
import { niceTicks } from '../../../src/report/chart';
import {
  gradientColor,
  roundedRectPath,
  toPdfText,
  wrapText,
} from '../../../src/report/pdf-layout';
import { PdfSessionReportBuilder } from '../../../src/report/session-report';
import { displayNumber, experimentNumber } from '../../../src/sessions/experiment-number';
import type { PhotoRecord, SessionRecord } from '../../../src/sessions/types';
import { sampleJpeg, tubeGrid, whiteGrid } from '../support/inputs';

const session: SessionRecord = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  username: 'researcher',
  secretHash: 'x',
  startedAt: '2026-11-02T10:00:00.000Z',
  expiresAt: '2026-11-02T11:00:00.000Z',
  status: 'active',
  timeZone: 'Asia/Kolkata',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari',
  whitePhotoId: 'white-1',
  blankPhotoId: 'blank-1',
  finishedAt: '2026-11-02T10:45:00.000Z',
};

const base = {
  sessionId: session.sessionId,
  createdAt: '2026-11-02T10:05:00.000Z',
  file: { name: 'IMG_0001.jpg', type: 'image/jpeg', size: 2_400_000, source: 'camera' as const },
  image: { width: 1600, height: 1200 },
  originalKey: 'o',
  previewKey: 'p',
  uploaded: true,
  replaced: false,
};

const white = calibrateWhite(whiteGrid());
const blankMeasurement = measureRegion(tubeGrid(70, 120, 200), white.gains);
const sampleMeasurement = measureRegion(tubeGrid(150, 160, 90), white.gains);

const photos: PhotoRecord[] = [
  { ...base, photoId: 'white-1', kind: 'white', grid: whiteGrid(), white },
  {
    ...base,
    photoId: 'blank-1',
    kind: 'blank',
    grid: tubeGrid(70, 120, 200),
    measurement: blankMeasurement,
    comparedWith: { whitePhotoId: 'white-1' },
  },
  {
    ...base,
    photoId: 'sample-1',
    kind: 'sample',
    grid: tubeGrid(150, 160, 90),
    measurement: sampleMeasurement,
    comparison: compareWithBlank(sampleMeasurement, blankMeasurement),
    comparedWith: { whitePhotoId: 'white-1', blankPhotoId: 'blank-1' },
    sample: {
      label: 'Saliva A ≥ test - µ 1:100',
      dilutionFactor: 100,
      notes: 'Heated 5 min → photographed',
      sequence: 1,
    },
  },
  {
    ...base,
    photoId: 'white-0',
    kind: 'white',
    grid: whiteGrid(),
    white,
    replaced: true,
    uploaded: false,
  },
  {
    ...base,
    photoId: 'sample-2',
    kind: 'sample',
    grid: tubeGrid(120, 140, 160),
    measurement: measureRegion(tubeGrid(120, 140, 160), white.gains),
    comparison: compareWithBlank(
      measureRegion(tubeGrid(120, 140, 160), white.gains),
      blankMeasurement,
    ),
    comparedWith: { whitePhotoId: 'white-1', blankPhotoId: 'blank-1' },
    sample: { label: 'Saliva B with a much longer label than fits', notes: '', sequence: 2 },
  },
  {
    ...base,
    photoId: 'sample-x',
    kind: 'sample',
    grid: tubeGrid(150, 160, 90),
    uploaded: false,
    quarantined: true,
    scan: {
      status: 'unsafe',
      findings: [{ code: 'script', message: 'The photo contains script code' }],
      scannedAt: '2026-11-02T10:06:00.000Z',
    },
    sample: { label: 'Rejected', notes: '', sequence: 3 },
  },
];

describe('PdfSessionReportBuilder', () => {
  it('builds a multi-page PDF with photos, results and the reference curves', async () => {
    const previews = new Map([
      ['white-1', sampleJpeg()],
      ['blank-1', sampleJpeg()],
    ]);
    const builder = new PdfSessionReportBuilder(buildReferenceCurves);

    const bytes = await builder.build({
      session,
      photos,
      previews,
      generatedAt: new Date('2026-11-02T10:45:00.000Z'),
      fileRetentionDays: 7,
    });
    const pdf = await PDFDocument.load(bytes);

    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    expect(pdf.getPageCount()).toBeGreaterThanOrEqual(5);
    expect(pdf.getTitle()).toBe('Amylase Sensor experiment No. 98447377');
  });

  it('copes with an empty, unfinished session', async () => {
    const bytes = await new PdfSessionReportBuilder(() => []).build({
      session: {
        ...session,
        whitePhotoId: undefined,
        blankPhotoId: undefined,
        finishedAt: undefined,
      },
      photos: [],
      previews: new Map(),
      generatedAt: new Date('2026-11-02T11:00:00.000Z'),
      fileRetentionDays: 7,
    });

    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThanOrEqual(2);
  });

  it('still builds the report when a stored preview is not a readable JPEG', async () => {
    const bytes = await new PdfSessionReportBuilder(() => []).build({
      session,
      photos,
      previews: new Map([['white-1', new Uint8Array([1, 2, 3, 4])]]),
      generatedAt: new Date('2026-11-02T10:45:00.000Z'),
      fileRetentionDays: 7,
    });

    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThanOrEqual(2);
  });
});

describe('PDF helpers', () => {
  it('replaces characters the standard PDF fonts cannot show', () => {
    expect(toPdfText('Δ ≥ µ — “ok” → 😀')).toBe('Delta >= µ — “ok” -> ?');
  });

  it('wraps long text and splits unbreakable words', async () => {
    const font = await (await PDFDocument.create()).embedFont('Helvetica');

    const lines = wrapText(`short words here ${'x'.repeat(200)}`, font, 10, 120);

    expect(lines.length).toBeGreaterThan(3);
    expect(lines.every((line) => font.widthOfTextAtSize(line, 10) <= 120)).toBe(true);
  });

  it('picks round axis ticks', () => {
    expect(niceTicks(0, 2.1)).toEqual([0, 0.5, 1, 1.5, 2, 2.5]);
    expect(niceTicks(0, 2)).toEqual([0, 0.5, 1, 1.5, 2]);
    expect(niceTicks(0, 250)).toEqual([0, 50, 100, 150, 200, 250]);
    expect(niceTicks(0, 0)).toEqual([0]);
  });

  it('blends the brand gradient from teal through cyan to indigo', () => {
    const channels = (t: number) => {
      const { red, green, blue } = gradientColor(t) as unknown as Record<string, number>;
      return [red, green, blue].map((value) => Math.round((value ?? 0) * 255));
    };

    expect(channels(-1)).toEqual([13, 148, 136]);
    expect(channels(0.5)).toEqual([8, 145, 178]);
    expect(channels(2)).toEqual([99, 102, 241]);
  });

  it('draws rounded rectangles with curved corners no larger than half the shortest side', () => {
    expect(roundedRectPath(20, 10, 4)).toMatch(/^M 4\.00 0 H 16\.00 C /);
    expect(roundedRectPath(20, 4, 10)).toMatch(/^M 2\.00 0 H 18\.00 C /);
  });
});

describe('experiment numbers', () => {
  it('turns a UUID into a stable, zero-padded number for people to quote', () => {
    expect(experimentNumber('11111111-1111-4111-8111-111111111111')).toBe('98447377');
    expect(displayNumber('00000000-0001-4000-8000-000000000001', 6)).toBe('000001');
    expect(experimentNumber('ffffffff-ffff-4fff-bfff-ffffffffffff')).toMatch(/^\d{8}$/);
  });
});
