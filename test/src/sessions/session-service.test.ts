import { deflateSync } from 'node:zlib';
import { pendingDilutionModel, type DilutionModel } from '../../../src/analysis/dilution';
import {
  reportFileName,
  SessionError,
  SessionService,
  type ReportBuilder,
  type SessionReportInput,
} from '../../../src/sessions/session-service';
import type { SessionRecord } from '../../../src/sessions/types';
import { InMemorySessions, InMemoryStorage, sequentialIds, TestClock } from '../support/fakes';
import {
  blankInput,
  failingWhiteGrid,
  sampleInput,
  sampleJpeg,
  whiteInput,
} from '../support/inputs';

class RecordingReports implements ReportBuilder {
  readonly inputs: SessionReportInput[] = [];

  build(input: SessionReportInput): Promise<Uint8Array> {
    this.inputs.push(input);
    return Promise.resolve(new TextEncoder().encode('%PDF-test'));
  }
}

const SESSION: SessionRecord = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  username: 'researcher',
  secretHash: 'secret-hash',
  startedAt: '2026-11-02T10:00:00.000Z',
  expiresAt: '2026-11-02T11:00:00.000Z',
  status: 'active',
  timeZone: 'Asia/Kolkata',
  userAgent: 'Safari',
};

const setup = (dilutionModel: DilutionModel = pendingDilutionModel) => {
  const sessions = new InMemorySessions();
  const storage = new InMemoryStorage();
  const reports = new RecordingReports();
  const clock = new TestClock();
  const service = new SessionService(sessions, storage, reports, clock, sequentialIds(), {
    fileRetentionDays: 7,
    dilutionModel,
  });
  void sessions.createSession(SESSION);
  const latest = async (): Promise<SessionRecord> => {
    const found = await sessions.findSession(SESSION.sessionId);
    if (found === undefined) throw new Error('missing session');
    return found;
  };
  const upload = async (
    photoId: string,
    original: Uint8Array | string = sampleJpeg(),
  ): Promise<unknown> => {
    const photo = sessions.photos.get(photoId);
    if (photo === undefined) throw new Error('missing photo');
    await storage.putObject(photo.originalKey, original, photo.file.type);
    await storage.putObject(photo.previewKey, sampleJpeg(), 'image/jpeg');
    return service.completeUpload(await latest(), photoId);
  };
  return { sessions, storage, reports, clock, service, latest, upload };
};

const expectSessionError = async (action: Promise<unknown>, status: number): Promise<void> => {
  await expect(action).rejects.toBeInstanceOf(SessionError);
  await expect(action).rejects.toMatchObject({ status });
};

describe('SessionService', () => {
  it('records the white calibration, returns upload links and stores the analysis in S3 and DynamoDB', async () => {
    const { service, storage, latest } = setup();

    const recorded = await service.recordPhoto(await latest(), whiteInput());

    expect(recorded.photo.white?.status).toBe('pass');
    expect(recorded.photo).not.toHaveProperty('grid');
    expect(recorded.uploads.original.url).toContain(
      `sessions/${SESSION.sessionId}/photos/${recorded.photo.photoId}/original.jpg`,
    );
    expect(recorded.uploads.original.url).toContain(`length=${String(whiteInput().file.size)}`);
    expect(recorded.uploads.preview.url).toContain(
      `length=${String(whiteInput().file.previewSize)}`,
    );
    expect(recorded.uploads.preview.contentType).toBe('image/jpeg');
    expect(
      storage.objects.get(
        `sessions/${SESSION.sessionId}/photos/${recorded.photo.photoId}/analysis.json`,
      )?.contentType,
    ).toBe('application/json');
    expect((await latest()).whitePhotoId).toBe(recorded.photo.photoId);
  });

  it('enforces the order white -> blank -> samples', async () => {
    const { service, latest } = setup();

    await expectSessionError(service.recordPhoto(await latest(), blankInput()), 409);
    await expectSessionError(service.recordPhoto(await latest(), sampleInput()), 409);

    await service.recordPhoto(await latest(), whiteInput(failingWhiteGrid()));
    await expectSessionError(service.recordPhoto(await latest(), blankInput()), 409);

    await service.recordPhoto(await latest(), whiteInput());
    await expectSessionError(
      service.recordPhoto(await latest(), { ...blankInput(), region: undefined }),
      400,
    );
    await expectSessionError(service.recordPhoto(await latest(), sampleInput()), 409);

    const blank = await service.recordPhoto(await latest(), blankInput());
    expect((await latest()).blankPhotoId).toBe(blank.photo.photoId);
    await expectSessionError(
      service.recordPhoto(await latest(), { ...sampleInput(), sample: undefined }),
      400,
    );
  });

  it('compares samples with the blank and the white calibration and numbers them', async () => {
    const { service, latest } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());
    const blank = await service.recordPhoto(await latest(), blankInput());
    const first = await service.recordPhoto(await latest(), sampleInput('A'));
    const second = await service.recordPhoto(await latest(), sampleInput('B'));

    expect(first.photo.comparison?.measures).toHaveLength(13);
    expect(first.photo.comparedWith).toEqual({
      whitePhotoId: white.photo.photoId,
      blankPhotoId: blank.photo.photoId,
    });
    expect([first.photo.sample?.sequence, second.photo.sample?.sequence]).toEqual([1, 2]);

    const state = await service.getState(await latest());
    expect(state.samples.map((sample) => sample.sample?.label)).toEqual(['A', 'B']);
    expect(state.white?.photoId).toBe(white.photo.photoId);
    expect(state.session.serverTime).toBe('2026-11-02T10:00:00.000Z');
  });

  it('lets a white or blank be retaken only until the next step has started', async () => {
    const { service, sessions, latest } = setup();

    const firstWhite = await service.recordPhoto(await latest(), whiteInput());
    const secondWhite = await service.recordPhoto(await latest(), whiteInput());
    expect(sessions.photos.get(firstWhite.photo.photoId)?.replaced).toBe(true);
    expect((await latest()).whitePhotoId).toBe(secondWhite.photo.photoId);

    const firstBlank = await service.recordPhoto(await latest(), blankInput());
    const secondBlank = await service.recordPhoto(await latest(), blankInput());
    expect(sessions.photos.get(firstBlank.photo.photoId)?.replaced).toBe(true);
    expect((await latest()).blankPhotoId).toBe(secondBlank.photo.photoId);
    await expectSessionError(service.recordPhoto(await latest(), whiteInput()), 409);

    await service.recordPhoto(await latest(), sampleInput());
    await expectSessionError(service.recordPhoto(await latest(), blankInput()), 409);
  });

  it('confirms uploads only when both files are in storage', async () => {
    const { service, storage, latest, upload } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());

    await expectSessionError(service.completeUpload(await latest(), 'unknown'), 404);
    await expectSessionError(service.completeUpload(await latest(), white.photo.photoId), 409);

    const outcome = await upload(white.photo.photoId);

    expect(outcome).toMatchObject({
      status: 'accepted',
      photo: {
        uploaded: true,
        measurementSource: 'browser-reported',
        scan: { status: 'clean', detectedType: 'image/jpeg', findings: [] },
      },
    });
    expect(
      storage.objects.has(
        `sessions/${SESSION.sessionId}/verified/${white.photo.photoId}/original.jpg`,
      ),
    ).toBe(true);
    expect(
      storage.objects.has(
        `sessions/${SESSION.sessionId}/verified/${white.photo.photoId}/preview.jpg`,
      ),
    ).toBe(true);
    expect(
      storage.objects.has(
        `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/original.jpg`,
      ),
    ).toBe(false);
    expect(
      storage.objects.has(
        `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/preview.jpg`,
      ),
    ).toBe(false);
    expect((await service.getState(await latest())).white?.uploaded).toBe(true);

    // Restoring staging keys for oversized checks
    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/original.jpg`,
      new Uint8Array(31 * 1024 * 1024),
      'image/jpeg',
    );
    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/preview.jpg`,
      new Uint8Array(10),
      'image/jpeg',
    );
    await expectSessionError(service.completeUpload(await latest(), white.photo.photoId), 400);

    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/original.jpg`,
      new Uint8Array(10),
      'image/jpeg',
    );
    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${white.photo.photoId}/preview.jpg`,
      new Uint8Array(6 * 1024 * 1024),
      'image/jpeg',
    );
    await expectSessionError(service.completeUpload(await latest(), white.photo.photoId), 400);
  });

  it('moves unsafe uploads to quarantine, records why, and leaves them out of the experiment', async () => {
    const { service, storage, sessions, reports, latest, upload } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());
    const photoId = white.photo.photoId;
    const prefix = `sessions/${SESSION.sessionId}/photos/${photoId}`;

    const outcome = await upload(photoId, 'GIF89a<script>alert(1)</script>');

    expect(outcome).toEqual({
      status: 'quarantined',
      findings: [
        { code: 'type-mismatch', message: 'The photo looks like GIF instead of JPEG' },
        { code: 'script', message: 'The photo contains script code' },
      ],
    });
    expect(storage.objects.has(`${prefix}/original.jpg`)).toBe(false);
    expect(storage.objects.has(`${prefix}/preview.jpg`)).toBe(false);
    expect(storage.objects.has(`quarantine/${SESSION.sessionId}/${photoId}/original.jpg`)).toBe(
      true,
    );
    expect(storage.objects.has(`quarantine/${SESSION.sessionId}/${photoId}/preview.jpg`)).toBe(
      true,
    );
    const report = storage.objects.get(`quarantine/${SESSION.sessionId}/${photoId}/scan.json`);
    expect(typeof report?.body === 'string' && report.body.includes('"researcher"')).toBe(true);
    expect(sessions.photos.get(photoId)).toMatchObject({
      uploaded: false,
      quarantined: true,
      scan: { status: 'unsafe' },
    });
    expect((await service.getState(await latest())).white).toBeUndefined();
    await expectSessionError(service.completeUpload(await latest(), photoId), 404);

    const retaken = await service.recordPhoto(await latest(), whiteInput());
    await upload(retaken.photo.photoId);
    await service.recordPhoto(await latest(), blankInput());
    await service.finish(await latest());
    expect(reports.inputs[0]?.previews.has(photoId)).toBe(false);
    expect(reports.inputs[0]?.previews.has(retaken.photo.photoId)).toBe(true);
  });

  it('quarantines files that are not images at all', async () => {
    const { service, latest, upload } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());

    const outcome = await upload(white.photo.photoId, 'MZ This program cannot be run in DOS mode');

    expect(outcome).toMatchObject({
      status: 'quarantined',
      findings: [{ code: 'not-an-image' }, { code: 'executable' }],
    });
  });

  it('uses the dilution model for samples, and leaves the dilution pending without one', async () => {
    const modelled = setup({ estimate: () => 50 });
    const pending = setup();

    for (const { service, latest } of [modelled, pending]) {
      await service.recordPhoto(await latest(), whiteInput());
      await service.recordPhoto(await latest(), blankInput());
    }

    const withModel = await modelled.service.recordPhoto(await modelled.latest(), sampleInput());
    const withoutModel = await pending.service.recordPhoto(await pending.latest(), sampleInput());

    expect(withModel.photo.sample?.dilutionFactor).toBe(50);
    expect(withoutModel.photo.sample).not.toHaveProperty('dilutionFactor');
  });

  it('ends the experiment when the user signs out', async () => {
    const { service, clock, latest } = setup();
    clock.advanceMinutes(5);
    await service.signOut(await latest());

    expect(await latest()).toMatchObject({
      status: 'finished',
      finishedAt: '2026-11-02T10:05:00.000Z',
    });
    await expectSessionError(service.recordPhoto(await latest(), whiteInput()), 409);
  });

  it('leaves out previews that grew too large after the upload was confirmed', async () => {
    const { service, storage, reports, latest, upload } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());
    await upload(white.photo.photoId);
    await storage.putObject(
      `sessions/${SESSION.sessionId}/verified/${white.photo.photoId}/preview.jpg`,
      new Uint8Array(6 * 1024 * 1024),
      'image/jpeg',
    );

    await service.finish(await latest());

    expect(reports.inputs[0]?.previews.size).toBe(0);
  });

  it('refuses changes once the 60 minutes are up', async () => {
    const { service, clock, latest } = setup();
    clock.advanceMinutes(60);

    await expectSessionError(service.recordPhoto(await latest(), whiteInput()), 409);
  });

  it('finishes with a PDF of the uploaded photos, a JSON snapshot without the secret, and a download link', async () => {
    const { service, storage, reports, latest, upload } = setup();
    const white = await service.recordPhoto(await latest(), whiteInput());
    await upload(white.photo.photoId);
    await service.recordPhoto(await latest(), blankInput());

    const download = await service.finish(await latest());

    expect(download.fileName).toBe('amylase-experiment-20261102-1530-98447377.pdf');
    expect(download.reportUrl).toContain(`sessions/${SESSION.sessionId}/report.pdf`);
    expect(download.storedForDays).toBe(7);
    expect(reports.inputs[0]?.fileRetentionDays).toBe(7);
    expect(reports.inputs[0]?.previews.size).toBe(1);
    expect(reports.inputs[0]?.photos).toHaveLength(2);
    expect(storage.objects.get(`sessions/${SESSION.sessionId}/report.pdf`)?.contentType).toBe(
      'application/pdf',
    );
    const snapshot = storage.objects.get(`sessions/${SESSION.sessionId}/session.json`)?.body;
    expect(
      typeof snapshot === 'string' &&
        !snapshot.includes('secret-hash') &&
        snapshot.includes('"photos"'),
    ).toBe(true);
    const finished = await latest();
    expect(finished.status).toBe('finished');
    expect(finished.reportKey).toBe(`sessions/${SESSION.sessionId}/report.pdf`);
    expect(reports.inputs[0]?.session).toMatchObject({
      status: 'finished',
      finishedAt: finished.finishedAt,
    });
    await expectSessionError(service.recordPhoto(finished, whiteInput()), 409);
  });

  it("returns or builds the previous session's report for the same user only", async () => {
    const { service, sessions, storage, reports } = setup();
    const previous = { ...SESSION, sessionId: '22222222-2222-4222-8222-222222222222' };
    await sessions.createSession(previous);
    const current = {
      ...SESSION,
      sessionId: '33333333-3333-4333-8333-333333333333',
      previousSessionId: previous.sessionId,
    };

    const built = await service.previousReport(current);
    const again = await service.previousReport(current);

    expect(built.reportUrl).toContain(`sessions/${previous.sessionId}/report.pdf`);
    expect(again.reportUrl).toBe(built.reportUrl);
    expect(reports.inputs).toHaveLength(1);
    expect((await sessions.findSession(previous.sessionId))?.status).toBe('finished');
    await expectSessionError(service.previousReport(SESSION), 404);
    await expectSessionError(service.previousReport({ ...current, username: 'someone-else' }), 404);

    storage.objects.delete(`sessions/${previous.sessionId}/report.pdf`);
    await service.previousReport(current);
    expect(reports.inputs).toHaveLength(2);
  });

  it('caps the number of photos per session', async () => {
    const { service, latest } = setup();
    for (let index = 0; index < 60; index += 1) {
      await service.recordPhoto(await latest(), whiteInput());
    }
    await expectSessionError(service.recordPhoto(await latest(), whiteInput()), 409);
  });

  it('names report files with the local start time and the experiment number', () => {
    expect(reportFileName({ ...SESSION, timeZone: 'UTC' })).toBe(
      'amylase-experiment-20261102-1000-98447377.pdf',
    );
  });

  it('recomputes grid measurements server-side for lossless PNG uploads', async () => {
    const { service, storage, latest } = setup();
    const width = 12;
    const height = 12;
    const raw = new Uint8Array(height * (1 + width * 3));
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = y * (1 + width * 3) + 1 + x * 3;
        raw[i] = 230;
        raw[i + 1] = 228;
        raw[i + 2] = 225;
      }
    }
    const chunk = (type: string, data: Uint8Array): Uint8Array => {
      const buf = new Uint8Array(12 + data.length);
      new DataView(buf.buffer).setUint32(0, data.length);
      buf.set(Buffer.from(type, 'ascii'), 4);
      buf.set(data, 8);
      return buf;
    };
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, width);
    new DataView(ihdr.buffer).setUint32(4, height);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const png = Buffer.concat([
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', new Uint8Array()),
    ]);

    const white = whiteInput();
    const recorded = await service.recordPhoto(await latest(), {
      ...white,
      image: { width, height },
      file: { ...white.file, name: 'white.png', type: 'image/png', size: png.byteLength },
      grid: {
        cols: 12,
        rows: 12,
        cells: Array.from({ length: 144 }, () => [230, 228, 225, 0, 0, 0]),
      },
    });
    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${recorded.photo.photoId}/original.png`,
      png,
      'image/png',
    );
    await storage.putObject(
      `sessions/${SESSION.sessionId}/photos/${recorded.photo.photoId}/preview.jpg`,
      sampleJpeg(),
      'image/jpeg',
    );
    const outcome = await service.completeUpload(await latest(), recorded.photo.photoId);
    expect(outcome).toMatchObject({
      status: 'accepted',
      photo: { measurementSource: 'server-recomputed' },
    });
  });
});
