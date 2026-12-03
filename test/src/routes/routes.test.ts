import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { LoginResult } from '../../../src/auth/auth-service';
import { readEnvironment } from '../../../src/handlers/environment';
import { Authenticated } from '../../../src/routes/authenticated';
import { LoginRoute } from '../../../src/routes/login-route';
import { NotFoundRoute } from '../../../src/routes/not-found-route';
import { BlockedPage, PageRoute, type PageName } from '../../../src/routes/page-routes';
import {
  CompleteUploadRoute,
  FinishSessionRoute,
  LogoutRoute,
  PreviousReportRoute,
  RecordPhotoRoute,
  SessionStateRoute,
} from '../../../src/routes/session-routes';
import {
  contentSecurityPolicy,
  FileAssetSource,
  StaticAssetsRoute,
} from '../../../src/routes/static-assets-route';
import type { AccessDecision, DeviceIdentity } from '../../../src/security/device-access';
import { SessionError } from '../../../src/sessions/session-service';
import type { SessionRecord } from '../../../src/sessions/types';
import { request } from '../support/http';
import { sampleInput, whiteInput } from '../support/inputs';

const SESSION = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  username: 'aakriti',
  startedAt: '2026-11-02T10:00:00.000Z',
  expiresAt: '2026-11-02T11:00:00.000Z',
} as SessionRecord;

const json = (response: { body: string }): unknown => JSON.parse(response.body);

const IDENTITY: DeviceIdentity = {
  key: 'device#AAAAAAAAAAAAAAAAAAAAAA',
  keys: ['device#AAAAAAAAAAAAAAAAAAAAAA', 'ip#203.0.113.10'],
  ipAddress: '203.0.113.10',
  deviceType: 'iPhone - Safari',
  userAgent: 'Safari',
  location: 'IN',
};

const fakeDevices = (access: AccessDecision = { allowed: true }) => ({
  identify: jest.fn().mockReturnValue(IDENTITY),
  recordFailedLogin: jest.fn().mockResolvedValue(access),
  recordSuccessfulLogin: jest.fn().mockResolvedValue(undefined),
  recordUnsafeUpload: jest.fn().mockResolvedValue(access),
});

const fakeLog = () => ({ event: jest.fn() });

describe('LoginRoute', () => {
  const route = (result: LoginResult, devices = fakeDevices()) =>
    new LoginRoute({ login: jest.fn().mockResolvedValue(result) }, devices, fakeLog());
  const login = (body: unknown) =>
    request({ method: 'POST', body: JSON.stringify(body), headers: { 'user-agent': 'Safari' } });

  it('sets a session cookie scoped to the stage on success and clears the device strikes', async () => {
    const auth = {
      login: jest.fn().mockResolvedValue({ outcome: 'success', session: SESSION, token: 'token' }),
    };
    const devices = fakeDevices();
    const log = fakeLog();

    const response = await new LoginRoute(auth, devices, log).handle(
      login({ username: 'Aakriti', password: 'pw', timeZone: 'Asia/Kolkata' }),
    );

    expect(response.statusCode).toBe(200);
    expect(response.cookies).toEqual([
      'amylase_session=token; Path=/prod/; Max-Age=3600; HttpOnly; Secure; SameSite=Strict',
    ]);
    expect(auth.login).toHaveBeenCalledWith('Aakriti', 'pw', {
      timeZone: 'Asia/Kolkata',
      userAgent: 'Safari',
    });
    expect(json(response)).toEqual({ sessionId: SESSION.sessionId, expiresAt: SESSION.expiresAt });
    expect(devices.recordSuccessfulLogin).toHaveBeenCalledWith(IDENTITY);
    expect(devices.recordFailedLogin).not.toHaveBeenCalled();
    expect(log.event).toHaveBeenCalledWith(
      'login-succeeded',
      expect.objectContaining({ username: 'aakriti', ipAddress: '203.0.113.10', location: 'IN' }),
    );
  });

  it('falls back to UTC for missing or unknown time zones', async () => {
    const auth = { login: jest.fn().mockResolvedValue({ outcome: 'invalid' }) };

    await new LoginRoute(auth, fakeDevices(), fakeLog()).handle(
      login({ username: 'a', password: 'b', timeZone: 'Mars/Base' }),
    );
    await new LoginRoute(auth, fakeDevices(), fakeLog()).handle(
      login({ username: 'a', password: 'b' }),
    );

    expect(auth.login).toHaveBeenNthCalledWith(
      1,
      'a',
      'b',
      expect.objectContaining({ timeZone: 'UTC' }),
    );
    expect(auth.login).toHaveBeenNthCalledWith(
      2,
      'a',
      'b',
      expect.objectContaining({ timeZone: 'UTC' }),
    );
  });

  it('answers 400 for bad input, 401 for wrong credentials and 429 when locked, counting each failure against the device', async () => {
    const devices = fakeDevices();
    expect((await route({ outcome: 'invalid' }).handle(login({ username: '' }))).statusCode).toBe(
      400,
    );
    expect(
      (await route({ outcome: 'invalid' }, devices).handle(login({ username: 'a', password: 'b' })))
        .statusCode,
    ).toBe(401);
    const locked = await route({ outcome: 'locked', retryAfterMinutes: 12 }, devices).handle(
      login({ username: 'a', password: 'b' }),
    );
    expect(locked.statusCode).toBe(429);
    expect(json(locked)).toEqual({ error: 'Too many failed attempts. Try again in 12 minutes.' });
    expect(devices.recordFailedLogin).toHaveBeenCalledTimes(2);
    expect(devices.recordFailedLogin).toHaveBeenCalledWith(IDENTITY, 'a');
  });

  it('refuses with 403 once the device is blocked by repeated failures', async () => {
    const log = fakeLog();
    const blocked = await new LoginRoute(
      { login: jest.fn().mockResolvedValue({ outcome: 'invalid' }) },
      fakeDevices({ allowed: false, permanent: false, retryAfterMinutes: 10 }),
      log,
    ).handle(login({ username: 'a', password: 'b' }));

    expect(blocked.statusCode).toBe(403);
    expect(json(blocked)).toEqual({
      error:
        'This device is blocked for 10 more minutes after repeated failed sign-ins or unsafe uploads.',
      blocked: true,
    });
    expect(log.event).toHaveBeenCalledWith(
      'login-failed',
      expect.objectContaining({ username: 'a' }),
    );
  });

  it('refuses unsafe usernames before checking them', async () => {
    const devices = fakeDevices();
    const response = await route({ outcome: 'invalid' }, devices).handle(
      login({ username: '<script>alert(1)</script>', password: 'b' }),
    );

    expect(response.statusCode).toBe(400);
    expect(devices.identify).not.toHaveBeenCalled();
  });
});

describe('Authenticated', () => {
  it('passes the session to the inner route or answers 401 and clears the cookie', async () => {
    const inner = { handle: jest.fn().mockReturnValue({ statusCode: 204, headers: {}, body: '' }) };
    const signedIn = new Authenticated(
      { authenticate: jest.fn().mockResolvedValue(SESSION) },
      inner,
    );
    const signedOut = new Authenticated(
      { authenticate: jest.fn().mockResolvedValue(undefined) },
      inner,
    );

    expect((await signedIn.handle(request())).statusCode).toBe(204);
    expect(inner.handle).toHaveBeenCalledWith(expect.anything(), SESSION);
    const denied = await signedOut.handle(request({ stage: '' }));
    expect(denied.statusCode).toBe(401);
    expect(denied.cookies?.[0]).toContain('Path=/;');
  });
});

describe('session routes', () => {
  const post = (body: unknown, params: Record<string, string> = {}) =>
    request({ method: 'POST', body: JSON.stringify(body), params });

  it('returns state, records photos and confirms uploads', async () => {
    const service = {
      getState: jest.fn().mockResolvedValue({ samples: [] }),
      recordPhoto: jest.fn().mockResolvedValue({ photo: { photoId: 'p' } }),
      completeUpload: jest
        .fn()
        .mockResolvedValue({ status: 'accepted', photo: { photoId: 'p', uploaded: true } }),
    };

    expect((await new SessionStateRoute(service).handle(request(), SESSION)).statusCode).toBe(200);
    expect(
      (await new RecordPhotoRoute(service).handle(post(whiteInput()), SESSION)).statusCode,
    ).toBe(201);
    expect(
      (await new RecordPhotoRoute(service).handle(post({ kind: 'white' }), SESSION)).statusCode,
    ).toBe(400);
    const completed = await new CompleteUploadRoute(service, fakeDevices(), fakeLog()).handle(
      post({}, { photoId: 'p' }),
      SESSION,
    );
    expect(json(completed)).toEqual({ photo: { photoId: 'p', uploaded: true } });
    expect(service.completeUpload).toHaveBeenCalledWith(SESSION, 'p');
  });

  it('warns about quarantined uploads, counts them against the device and reports a block', async () => {
    const quarantined = {
      completeUpload: jest.fn().mockResolvedValue({
        status: 'quarantined',
        findings: [{ code: 'not-an-image', message: 'the file is not a recognised image' }],
      }),
    };
    const devices = fakeDevices();
    const log = fakeLog();

    const warned = await new CompleteUploadRoute(quarantined, devices, log).handle(
      post({}, { photoId: 'p' }),
      SESSION,
    );
    const blocked = await new CompleteUploadRoute(
      quarantined,
      fakeDevices({ allowed: false, permanent: false, retryAfterMinutes: 10 }),
      fakeLog(),
    ).handle(post({}, { photoId: 'p' }), SESSION);

    expect(warned.statusCode).toBe(422);
    expect(json(warned)).toEqual({
      error:
        'Upload blocked: the file is not a recognised image. The file was moved to quarantine and not used. Uploading unsafe files again may lock you out of the website.',
      quarantined: true,
      blocked: false,
    });
    expect(devices.recordUnsafeUpload).toHaveBeenCalledWith(IDENTITY, 'aakriti', 'not-an-image');
    expect(log.event).toHaveBeenCalledWith(
      'unsafe-upload',
      expect.objectContaining({ username: 'aakriti', photoId: 'p' }),
    );
    expect(json(blocked)).toEqual(
      expect.objectContaining({
        blocked: true,
        error: expect.stringContaining('Access from this device is now blocked.') as string,
      }),
    );
  });

  it('signs out, ending the experiment and clearing the cookie', async () => {
    const service = { signOut: jest.fn().mockResolvedValue(undefined) };
    const log = fakeLog();

    const response = await new LogoutRoute(service, log).handle(
      request({ method: 'POST', path: '/api/logout' }),
      SESSION,
    );

    expect(json(response)).toEqual({ signedOut: true });
    expect(response.cookies?.[0]).toContain('Max-Age=0');
    expect(service.signOut).toHaveBeenCalledWith(SESSION);
    expect(log.event).toHaveBeenCalledWith('signed-out', {
      username: 'aakriti',
      ipAddress: '203.0.113.10',
    });
  });

  it('turns workflow errors into their HTTP status and rethrows anything else', async () => {
    const service = {
      recordPhoto: jest
        .fn()
        .mockRejectedValueOnce(new SessionError(409, 'Record a white first.'))
        .mockRejectedValueOnce(new Error('boom')),
    };
    const route = new RecordPhotoRoute(service);

    const conflict = await route.handle(post(whiteInput()), SESSION);

    expect(conflict.statusCode).toBe(409);
    expect(json(conflict)).toEqual({ error: 'Record a white first.' });
    await expect(route.handle(post(whiteInput()), SESSION)).rejects.toThrow('boom');
  });

  it('finishes the session, clears the cookie, and serves the previous report', async () => {
    const report = { reportUrl: 'https://download.test/r.pdf', fileName: 'r.pdf' };
    const service = {
      finish: jest.fn().mockResolvedValue(report),
      previousReport: jest.fn().mockResolvedValue(report),
    };

    const finished = await new FinishSessionRoute(service).handle(post({}), SESSION);
    const previous = await new PreviousReportRoute(service).handle(post({}), SESSION);

    expect(json(finished)).toEqual(report);
    expect(finished.cookies?.[0]).toContain('Max-Age=0');
    expect(json(previous)).toEqual(report);
  });

  it('sends unknown page addresses to the sign-in page and answers 404 for unknown API and asset paths', () => {
    const route = new NotFoundRoute();
    const page = route.handle(request({ path: '/results/today' }));

    expect(page.statusCode).toBe(302);
    expect(page.headers.Location).toBe('/prod/');
    expect(route.handle(request({ path: '/api/unknown' })).statusCode).toBe(404);
    expect(route.handle(request({ path: '/assets/a/b.js' })).statusCode).toBe(404);
    expect(route.handle(request({ method: 'POST', path: '/anything' })).statusCode).toBe(404);
    expect(route.handle(request({ path: '/x', stage: '<bad>' })).statusCode).toBe(404);
  });
});

describe('photo request validation', () => {
  const service = { recordPhoto: jest.fn() };
  const route = new RecordPhotoRoute(service);
  const record = async (body: unknown) => {
    const response = await route.handle(
      request({ method: 'POST', body: JSON.stringify(body) }),
      SESSION,
    );
    return {
      status: response.statusCode,
      error: (json(response) as { error?: string }).error ?? '',
    };
  };

  it('requires sample details for sample photos', async () => {
    const result = await record({
      ...whiteInput(),
      kind: 'sample',
      region: { x: 0, y: 0, width: 10, height: 10 },
    });

    expect(result.status).toBe(400);
    expect(result.error).toContain('sample');
  });

  it('requires the selected area to be inside the image', async () => {
    const result = await record({
      ...whiteInput(),
      kind: 'blank',
      region: { x: 1500, y: 0, width: 200, height: 100 },
    });

    expect(result.error).toContain('inside the image');
  });

  it('requires one cell per grid position and unsupported file types are refused', async () => {
    const grid = whiteInput().grid;

    expect(
      (await record({ ...whiteInput(), grid: { ...grid, cells: grid.cells.slice(1) } })).error,
    ).toContain('cols x rows');
    expect(
      (await record({ ...whiteInput(), file: { ...whiteInput().file, type: 'image/svg+xml' } }))
        .status,
    ).toBe(400);
    expect(
      (
        await record({
          ...whiteInput(),
          file: { ...whiteInput().file, type: 'application/pdf' },
        })
      ).status,
    ).toBe(400);
    expect(service.recordPhoto).not.toHaveBeenCalled();
  });

  it('accepts the additional image formats', async () => {
    const accepting = new RecordPhotoRoute({
      recordPhoto: jest.fn().mockResolvedValue({ photo: { photoId: 'p' } }),
    });
    for (const type of ['image/heic', 'image/webp', 'image/avif', 'image/gif', 'image/tiff']) {
      const body = JSON.stringify({ ...whiteInput(), file: { ...whiteInput().file, type } });
      expect((await accepting.handle(request({ method: 'POST', body }), SESSION)).statusCode).toBe(
        201,
      );
    }
  });

  it('refuses scripts, markup and path tricks in names and notes', async () => {
    const unsafe = [
      { ...sampleInput('<script>alert(1)</script>') },
      { ...sampleInput(), sample: { label: 'A', notes: 'see javascript:alert(1)' } },
      { ...sampleInput(), sample: { label: 'A', notes: '<img src=x onerror=alert(1)>' } },
      { ...sampleInput(), sample: { label: 'A\u0000', notes: '' } },
      { ...whiteInput(), file: { ...whiteInput().file, name: '../../etc/passwd.jpg' } },
      { ...whiteInput(), file: { ...whiteInput().file, name: 'C:\\photos\\a.jpg' } },
    ];

    for (const body of unsafe) {
      const result = await record(body);
      expect(result.status).toBe(400);
      expect(result.error).toContain('not allowed');
    }

    const accepting = new RecordPhotoRoute({
      recordPhoto: jest.fn().mockResolvedValue({ photo: { photoId: 'p' } }),
    });
    const body = JSON.stringify(sampleInput('Saliva A (x2) - 5min, 37 °C'));
    expect((await accepting.handle(request({ method: 'POST', body }), SESSION)).statusCode).toBe(
      201,
    );
  });
});

describe('pages', () => {
  const shell = '<base href="__BASE_HREF__"><body data-page="__PAGE__" data-detail="__DETAIL__">';
  const hosts = ['bucket.s3.us-east-1.amazonaws.com'];
  const assets = { read: (file: string) => (file === 'index.html' ? shell : undefined) };
  const page = (name: PageName, session: SessionRecord | undefined) =>
    new PageRoute(name, assets, { authenticate: jest.fn().mockResolvedValue(session) }, hosts);

  it('serves the sign-in page to signed-out visitors with the stage as base href and a strict CSP', async () => {
    const response = await page('login', undefined).handle(request());

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('<base href="/prod/"><body data-page="login" data-detail="">');
    expect(response.headers['Content-Security-Policy']).toBe(contentSecurityPolicy(hosts));
    expect(response.headers['Content-Security-Policy']).toContain(
      "connect-src 'self' https://bucket.s3.us-east-1.amazonaws.com",
    );
    expect((await page('login', undefined).handle(request({ stage: '' }))).body).toContain(
      'href="/"',
    );
  });

  it('redirects to the sign-in page, clearing the cookie, when the experiment page is opened without signing in', async () => {
    const response = await page('experiment', undefined).handle(request({ path: '/experiment' }));

    expect(response.statusCode).toBe(302);
    expect(response.headers.Location).toBe('/prod/');
    expect(response.cookies?.[0]).toContain('Max-Age=0');
    expect(response.body).toBe('');
  });

  it('serves the experiment page when signed in, and sends signed-in visitors past the sign-in page', async () => {
    const experiment = await page('experiment', SESSION).handle(request({ path: '/experiment' }));
    const login = await page('login', SESSION).handle(request());

    expect(experiment.statusCode).toBe(200);
    expect(experiment.body).toContain('data-page="experiment"');
    expect(login.statusCode).toBe(302);
    expect(login.headers.Location).toBe('/prod/experiment');
  });

  it('fails safely without a page or with a strange stage name', async () => {
    const missing = new PageRoute(
      'login',
      { read: () => undefined },
      { authenticate: jest.fn().mockResolvedValue(undefined) },
      hosts,
    );

    expect((await missing.handle(request())).statusCode).toBe(500);
    expect(
      (await page('experiment', SESSION).handle(request({ stage: '<script>' }))).statusCode,
    ).toBe(500);
  });

  it('shows blocked devices the blocked page with how long the block lasts', () => {
    const blocked = new BlockedPage(assets, hosts);

    const temporary = blocked.render(request(), {
      allowed: false,
      permanent: false,
      retryAfterMinutes: 7,
    });
    const permanent = blocked.render(request(), {
      allowed: false,
      permanent: true,
      retryAfterMinutes: 0,
    });
    const fallback = new BlockedPage({ read: () => undefined }, hosts).render(request(), {
      allowed: false,
      permanent: true,
      retryAfterMinutes: 0,
    });

    expect(temporary.statusCode).toBe(403);
    expect(temporary.body).toBe(
      '<base href="/prod/"><body data-page="blocked" data-detail="minutes:7">',
    );
    expect(temporary.headers['Content-Security-Policy']).toBe(contentSecurityPolicy(hosts));
    expect(permanent.body).toContain('data-detail="permanent"');
    expect(fallback.statusCode).toBe(403);
    expect(json(fallback)).toEqual({
      error:
        'This device is blocked from the Amylase sensor website. Ask the administrator to restore access.',
    });
  });
});

describe('static assets', () => {
  it('serves known assets only', () => {
    const assets = new Map([
      ['app.js', 'console.log(1)'],
      ['hero.svg', '<svg/>'],
    ]);
    const route = new StaticAssetsRoute({ read: (name) => assets.get(name) });

    expect(route.handle(request({ params: { name: 'app.js' } })).headers['Content-Type']).toBe(
      'text/javascript; charset=utf-8',
    );
    expect(route.handle(request({ params: { name: 'hero.svg' } })).headers['Content-Type']).toBe(
      'image/svg+xml',
    );
    expect(route.handle(request({ params: { name: 'app.css' } })).statusCode).toBe(404);
    expect(route.handle(request({ params: { name: '../secret' } })).statusCode).toBe(404);
  });

  it('lets browsers cache versioned assets for a year and revalidates the rest', () => {
    const route = new StaticAssetsRoute({ read: () => 'body {}' });

    expect(
      route.handle(request({ params: { name: 'app.js' }, query: { v: '0123456789ab' } })).headers[
        'Cache-Control'
      ],
    ).toBe('public, max-age=31536000, immutable');
    expect(route.handle(request({ params: { name: 'app.js' } })).headers['Cache-Control']).toBe(
      'no-cache',
    );
  });

  it('reads assets from disk once', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'assets-'));
    writeFileSync(path.join(directory, 'app.css'), 'body {}');
    const source = new FileAssetSource(directory);
    expect(source.read('app.css')).toBe('body {}');
    writeFileSync(path.join(directory, 'app.css'), 'changed');
    expect(source.read('app.css')).toBe('body {}');
    expect(source.read('missing.js')).toBeUndefined();
  });
});

describe('readEnvironment', () => {
  const env = {
    USERS_TABLE: 'u',
    SESSIONS_TABLE: 's',
    DEVICES_TABLE: 'd',
    BUCKET_NAME: 'b',
    AWS_REGION: 'us-east-1',
    ALLOWED_USERNAMES: ' Aakriti , smoketesting ',
  };

  it('reads the app settings with a 60-minute default session and the allowed users', () => {
    expect(readEnvironment(env)).toEqual({
      usersTable: 'u',
      sessionsTable: 's',
      devicesTable: 'd',
      bucketName: 'b',
      region: 'us-east-1',
      sessionMinutes: 60,
      allowedUsernames: new Set(['aakriti', 'smoketesting']),
      fileRetentionDays: 7,
    });
    expect(readEnvironment({ ...env, SESSION_MINUTES: '30' }).sessionMinutes).toBe(30);
    expect(readEnvironment({ ...env, FILE_RETENTION_DAYS: '3' }).fileRetentionDays).toBe(3);
  });

  it('fails fast on missing or invalid settings', () => {
    expect(() => readEnvironment({ ...env, BUCKET_NAME: '' })).toThrow('BUCKET_NAME');
    expect(() => readEnvironment({ ...env, DEVICES_TABLE: undefined })).toThrow('DEVICES_TABLE');
    expect(() => readEnvironment({ ...env, SESSION_MINUTES: '0' })).toThrow('SESSION_MINUTES');
    expect(() => readEnvironment({ ...env, FILE_RETENTION_DAYS: '1.5' })).toThrow(
      'FILE_RETENTION_DAYS',
    );
    expect(() => readEnvironment({ ...env, ALLOWED_USERNAMES: undefined })).toThrow(
      'ALLOWED_USERNAMES',
    );
    expect(() => readEnvironment({ ...env, ALLOWED_USERNAMES: ' , ' })).toThrow(
      'ALLOWED_USERNAMES',
    );
    expect(() => readEnvironment({ ...env, ALLOWED_USERNAMES: 'a b' })).toThrow(
      'ALLOWED_USERNAMES',
    );
  });
});
