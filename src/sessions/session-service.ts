import { compareWithBlank } from '../analysis/blank-comparison';
import type { DilutionModel } from '../analysis/dilution';
import { measureRegion } from '../analysis/region-analysis';
import type { GridMeasurement, PixelRect } from '../analysis/types';
import { calibrateWhite } from '../analysis/white-calibration';
import type { Clock, IdGenerator } from '../platform/runtime';
import { scanImage, type ScanFinding } from '../security/file-scanner';
import { storageKeys, type ImageType, type ObjectStorage } from '../storage/object-storage';
import { experimentNumber } from './experiment-number';
import {
  isExpired,
  type PhotoFile,
  type PhotoKind,
  type PhotoRecord,
  type SessionRecord,
  type SessionRepository,
} from './types';

export interface PhotoInput {
  readonly kind: PhotoKind;
  readonly file: PhotoFile & { readonly type: ImageType };
  readonly image: { readonly width: number; readonly height: number };
  readonly region?: PixelRect;
  readonly grid: GridMeasurement;
  readonly sample?: {
    readonly label: string;
    readonly notes: string;
  };
}

export type PhotoSummary = Omit<PhotoRecord, 'sessionId' | 'grid' | 'originalKey' | 'previewKey'>;

export interface UploadTarget {
  readonly url: string;
  readonly contentType: string;
}

export interface RecordedPhoto {
  readonly photo: PhotoSummary;
  readonly uploads: { readonly original: UploadTarget; readonly preview: UploadTarget };
}

export interface SessionState {
  readonly session: {
    readonly sessionId: string;
    readonly username: string;
    readonly startedAt: string;
    readonly expiresAt: string;
    readonly serverTime: string;
    readonly hasPreviousSession: boolean;
  };
  readonly white?: PhotoSummary;
  readonly blank?: PhotoSummary;
  readonly samples: readonly PhotoSummary[];
}

export interface ReportDownload {
  readonly reportUrl: string;
  readonly fileName: string;
  /** Days the stored report and photos are kept before S3 deletes them. */
  readonly storedForDays: number;
}

export interface SessionReportInput {
  readonly session: SessionRecord;
  readonly photos: readonly PhotoRecord[];
  readonly previews: ReadonlyMap<string, Uint8Array>;
  readonly generatedAt: Date;
  readonly fileRetentionDays: number;
}

export interface ReportBuilder {
  build(input: SessionReportInput): Promise<Uint8Array>;
}

export type UploadOutcome =
  | { readonly status: 'accepted'; readonly photo: PhotoSummary }
  | { readonly status: 'quarantined'; readonly findings: readonly ScanFinding[] };

export interface SessionSettings {
  readonly fileRetentionDays: number;
  readonly dilutionModel: DilutionModel;
}

export class SessionError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

const MAX_PHOTOS = 60;
const UPLOAD_URL_SECONDS = 600;
export const DOWNLOAD_URL_SECONDS = 900;
const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

export const summarizePhoto = ({
  sessionId: _sessionId,
  grid: _grid,
  originalKey: _originalKey,
  previewKey: _previewKey,
  ...summary
}: PhotoRecord): PhotoSummary => summary;

const current = (
  photos: readonly PhotoRecord[],
  photoId: string | undefined,
): PhotoRecord | undefined =>
  photos.find((photo) => photo.photoId === photoId && photo.quarantined !== true);

const samplesOf = (photos: readonly PhotoRecord[]): PhotoRecord[] =>
  photos.filter(
    (photo) => photo.kind === 'sample' && !photo.replaced && photo.quarantined !== true,
  );

export const reportFileName = (session: SessionRecord): string => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: session.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(session.startedAt));
  const part = (type: string): string => parts.find((item) => item.type === type)?.value ?? '00';
  return `amylase-experiment-${part('year')}${part('month')}${part('day')}-${part('hour')}${part('minute')}-${experimentNumber(session.sessionId)}.pdf`;
};

/** Runs one experiment: white calibration, then the blank, then any number of samples, then the report. */
export class SessionService {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly storage: ObjectStorage,
    private readonly reports: ReportBuilder,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly settings: SessionSettings,
  ) {}

  async getState(session: SessionRecord): Promise<SessionState> {
    const photos = await this.sessions.listPhotos(session.sessionId);
    const white = current(photos, session.whitePhotoId);
    const blank = current(photos, session.blankPhotoId);
    return {
      session: {
        sessionId: session.sessionId,
        username: session.username,
        startedAt: session.startedAt,
        expiresAt: session.expiresAt,
        serverTime: this.clock.now().toISOString(),
        hasPreviousSession: session.previousSessionId !== undefined,
      },
      ...(white === undefined ? {} : { white: summarizePhoto(white) }),
      ...(blank === undefined ? {} : { blank: summarizePhoto(blank) }),
      samples: samplesOf(photos).map(summarizePhoto),
    };
  }

  async recordPhoto(session: SessionRecord, input: PhotoInput): Promise<RecordedPhoto> {
    this.assertWritable(session);
    const photos = await this.sessions.listPhotos(session.sessionId);
    if (photos.length >= MAX_PHOTOS) {
      throw new SessionError(
        409,
        `An experiment can hold at most ${String(MAX_PHOTOS)} photos. Finish this experiment and start a new one.`,
      );
    }

    const photoId = this.ids.uuid();
    const record = this.analyse(session, photos, input, {
      sessionId: session.sessionId,
      photoId,
      kind: input.kind,
      createdAt: this.clock.now().toISOString(),
      file: input.file,
      image: input.image,
      ...(input.region === undefined ? {} : { region: input.region }),
      grid: input.grid,
      originalKey: storageKeys.original(session.sessionId, photoId, input.file.type),
      previewKey: storageKeys.preview(session.sessionId, photoId),
      uploaded: false,
      replaced: false,
    });

    await this.sessions.putPhoto(record);
    await this.storage.putObject(
      storageKeys.analysis(session.sessionId, photoId),
      JSON.stringify(record, null, 2),
      'application/json',
    );
    await this.makeCurrent(session, record);

    const [original, preview] = await Promise.all([
      this.storage.createUploadUrl(
        record.originalKey,
        input.file.type,
        UPLOAD_URL_SECONDS,
        input.file.size,
      ),
      this.storage.createUploadUrl(record.previewKey, 'image/jpeg', UPLOAD_URL_SECONDS),
    ]);

    return {
      photo: summarizePhoto(record),
      uploads: {
        original: { url: original, contentType: input.file.type },
        preview: { url: preview, contentType: 'image/jpeg' },
      },
    };
  }

  /** Confirms both files arrived, then scans them; unsafe files are moved to quarantine and not used. */
  async completeUpload(session: SessionRecord, photoId: string): Promise<UploadOutcome> {
    const photo = (await this.sessions.listPhotos(session.sessionId)).find(
      (item) => item.photoId === photoId && item.quarantined !== true,
    );
    if (photo === undefined) {
      throw new SessionError(404, 'Photo not found in this experiment.');
    }

    const [original, preview] = await Promise.all([
      this.storage.headObject(photo.originalKey),
      this.storage.headObject(photo.previewKey),
    ]);
    if (original === undefined || preview === undefined) {
      throw new SessionError(409, 'The photo upload did not reach storage. Please try again.');
    }
    if (original.size > MAX_UPLOAD_BYTES) {
      throw new SessionError(400, 'The photo is larger than 30 MB.');
    }
    if (preview.size > MAX_PREVIEW_BYTES) {
      throw new SessionError(400, 'The photo preview is larger than 5 MB.');
    }

    const [originalBytes, previewBytes] = await Promise.all([
      this.storage.getObject(photo.originalKey),
      this.storage.getObject(photo.previewKey),
    ]);
    const originalScan = scanImage(originalBytes ?? new Uint8Array(), photo.file.type as ImageType);
    const previewScan = scanImage(previewBytes ?? new Uint8Array(), 'image/jpeg');
    const findings = [
      ...originalScan.findings.map((finding) => ({
        ...finding,
        message: `The photo ${finding.message}`,
      })),
      ...previewScan.findings.map((finding) => ({
        ...finding,
        message: `The preview ${finding.message}`,
      })),
    ];

    const scannedAt = this.clock.now().toISOString();
    if (findings.length > 0) {
      await this.quarantine(session, photo, findings, scannedAt);
      return { status: 'quarantined', findings };
    }

    const scan = {
      status: 'clean' as const,
      ...(originalScan.detectedType === undefined
        ? {}
        : { detectedType: originalScan.detectedType }),
      findings: [],
      scannedAt,
    };
    await this.sessions.updatePhoto(session.sessionId, photoId, { uploaded: true, scan });
    return { status: 'accepted', photo: summarizePhoto({ ...photo, uploaded: true, scan }) };
  }

  /** Ends the experiment now (signing out); its report is built on request after the next sign-in. */
  async signOut(session: SessionRecord): Promise<void> {
    await this.sessions.updateSession(session.sessionId, {
      status: 'finished',
      finishedAt: this.clock.now().toISOString(),
    });
  }

  async finish(session: SessionRecord): Promise<ReportDownload> {
    const finishedAt = this.clock.now().toISOString();
    const reportKey = await this.writeReport({ ...session, status: 'finished', finishedAt });
    await this.sessions.updateSession(session.sessionId, {
      status: 'finished',
      finishedAt,
      reportKey,
    });
    return this.download(session, reportKey);
  }

  async previousReport(session: SessionRecord): Promise<ReportDownload> {
    const previous =
      session.previousSessionId === undefined
        ? undefined
        : await this.sessions.findSession(session.previousSessionId);
    if (previous?.username !== session.username) {
      throw new SessionError(404, 'There is no previous experiment.');
    }
    // The stored PDF is deleted after the retention period; rebuild it from DynamoDB if so.
    if (
      previous.reportKey !== undefined &&
      (await this.storage.headObject(previous.reportKey)) !== undefined
    ) {
      return this.download(previous, previous.reportKey);
    }

    const reportKey = await this.writeReport(previous);
    await this.sessions.updateSession(previous.sessionId, {
      status: 'finished',
      finishedAt: previous.finishedAt ?? previous.expiresAt,
      reportKey,
    });
    return this.download(previous, reportKey);
  }

  private assertWritable(session: SessionRecord): void {
    if (session.status !== 'active' || isExpired(session, this.clock.now())) {
      throw new SessionError(
        409,
        'This experiment has ended. Please sign in again to start a new one.',
      );
    }
  }

  private analyse(
    session: SessionRecord,
    photos: readonly PhotoRecord[],
    input: PhotoInput,
    base: PhotoRecord,
  ): PhotoRecord {
    const white = current(photos, session.whitePhotoId);
    const blank = current(photos, session.blankPhotoId);

    if (input.kind === 'white') {
      if (blank !== undefined) {
        throw new SessionError(
          409,
          'The white calibration cannot change after the blank is recorded. Start a new experiment to recalibrate.',
        );
      }
      return { ...base, white: calibrateWhite(input.grid) };
    }

    if (white?.white === undefined || white.white.status === 'fail') {
      throw new SessionError(409, 'Record a successful white calibration first.');
    }

    if (input.region === undefined) {
      throw new SessionError(400, 'Select the area of the tube to measure.');
    }

    const measurement = measureRegion(input.grid, white.white.gains);
    if (input.kind === 'blank') {
      if (samplesOf(photos).length > 0) {
        throw new SessionError(409, 'The blank cannot change after samples are recorded.');
      }
      return { ...base, measurement, comparedWith: { whitePhotoId: white.photoId } };
    }

    if (blank?.measurement === undefined || blank.measurement.status === 'fail') {
      throw new SessionError(409, 'Record a successful blank first.');
    }

    if (input.sample === undefined) {
      throw new SessionError(400, 'Enter the sample details.');
    }

    const dilutionFactor = this.settings.dilutionModel.estimate(measurement);
    return {
      ...base,
      measurement,
      comparison: compareWithBlank(measurement, blank.measurement),
      comparedWith: { whitePhotoId: white.photoId, blankPhotoId: blank.photoId },
      sample: {
        ...input.sample,
        sequence: samplesOf(photos).length + 1,
        ...(dilutionFactor === undefined ? {} : { dilutionFactor }),
      },
    };
  }

  private async quarantine(
    session: SessionRecord,
    photo: PhotoRecord,
    findings: readonly ScanFinding[],
    scannedAt: string,
  ): Promise<void> {
    const target = (key: string): string =>
      storageKeys.quarantine(session.sessionId, photo.photoId, key.split('/').pop() ?? 'file');
    await this.storage.moveObject(photo.originalKey, target(photo.originalKey));
    await this.storage.moveObject(photo.previewKey, target(photo.previewKey));
    await this.storage.putObject(
      storageKeys.quarantine(session.sessionId, photo.photoId, 'scan.json'),
      JSON.stringify(
        {
          username: session.username,
          photoId: photo.photoId,
          file: photo.file,
          findings,
          scannedAt,
        },
        null,
        2,
      ),
      'application/json',
    );
    await this.sessions.updatePhoto(session.sessionId, photo.photoId, {
      uploaded: false,
      quarantined: true,
      scan: { status: 'unsafe', findings, scannedAt },
    });
  }

  private async makeCurrent(session: SessionRecord, record: PhotoRecord): Promise<void> {
    if (record.kind === 'sample') {
      return;
    }
    const previousId = record.kind === 'white' ? session.whitePhotoId : session.blankPhotoId;
    if (previousId !== undefined) {
      await this.sessions.updatePhoto(session.sessionId, previousId, { replaced: true });
    }
    await this.sessions.updateSession(
      session.sessionId,
      record.kind === 'white' ? { whitePhotoId: record.photoId } : { blankPhotoId: record.photoId },
    );
  }

  private async writeReport(session: SessionRecord): Promise<string> {
    const photos = await this.sessions.listPhotos(session.sessionId);
    const previews = new Map<string, Uint8Array>();
    for (const photo of photos.filter(
      (item) => item.uploaded && !item.replaced && item.quarantined !== true,
    )) {
      // Upload links stay valid after confirmation, so the size is checked again before reading.
      const head = await this.storage.headObject(photo.previewKey);
      const bytes =
        head !== undefined && head.size <= MAX_PREVIEW_BYTES
          ? await this.storage.getObject(photo.previewKey)
          : undefined;
      if (bytes !== undefined) {
        previews.set(photo.photoId, bytes);
      }
    }

    const generatedAt = this.clock.now();
    const pdf = await this.reports.build({
      session,
      photos,
      previews,
      generatedAt,
      fileRetentionDays: this.settings.fileRetentionDays,
    });
    const reportKey = storageKeys.report(session.sessionId);
    await this.storage.putObject(reportKey, pdf, 'application/pdf');
    const { secretHash: _secretHash, ...publicSession } = session;
    await this.storage.putObject(
      storageKeys.snapshot(session.sessionId),
      JSON.stringify(
        { session: publicSession, photos, reportGeneratedAt: generatedAt.toISOString() },
        null,
        2,
      ),
      'application/json',
    );
    return reportKey;
  }

  private async download(session: SessionRecord, reportKey: string): Promise<ReportDownload> {
    const fileName = reportFileName(session);
    const reportUrl = await this.storage.createDownloadUrl(
      reportKey,
      fileName,
      'application/pdf',
      DOWNLOAD_URL_SECONDS,
    );
    return { reportUrl, fileName, storedForDays: this.settings.fileRetentionDays };
  }
}
