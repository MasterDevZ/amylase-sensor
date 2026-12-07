import { jsonResponse } from '../../../src/http/responses';
import {
  blockMessage,
  DEVICE_COOKIE,
  DeviceAccessService,
  deviceCookie,
  type DeviceIdentity,
  deviceTypeOf,
  normalizeIpKey,
  signDeviceId,
  verifyDeviceCookie,
} from '../../../src/security/device-access';
import { DeviceGuard } from '../../../src/security/device-guard';
import { consoleSecurityLog, type SecurityLog } from '../../../src/security/security-log';
import { InMemoryDevices, TestClock } from '../support/fakes';
import { request } from '../support/http';

const SECRET = 'unit-test-hmac-secret-0123456789abcdef';
const DEVICE_ID = 'Abcdefghijklmnopqrstuv';
const SIGNED_COOKIE = signDeviceId(DEVICE_ID, SECRET);
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const COOKIE = `${DEVICE_COOKIE}=${SIGNED_COOKIE}`;

const setup = () => {
  const devices = new InMemoryDevices();
  const clock = new TestClock();
  const log: SecurityLog = { event: jest.fn() };
  const service = new DeviceAccessService(devices, clock, SECRET, log);
  const identity = service.identify(
    request({
      headers: { cookie: COOKIE, 'user-agent': IPHONE, 'cloudfront-viewer-country': 'in' },
    }),
  );
  const failTimes = async (times: number, who: DeviceIdentity = identity) => {
    const results = [];
    for (let attempt = 0; attempt < times; attempt += 1) {
      results.push(await service.recordFailedLogin(who, 'researcher'));
    }
    return results;
  };
  return { devices, clock, log, service, identity, failTimes };
};

describe('DeviceAccessService', () => {
  it('recognises signed device cookies and records the device type, IP address and country', () => {
    const { identity } = setup();

    expect(identity).toEqual({
      key: `device#${DEVICE_ID}`,
      ipKey: 'ip#203.0.113.10',
      keys: [`device#${DEVICE_ID}`, 'ip#203.0.113.10'],
      ipAddress: '203.0.113.10',
      deviceType: 'iPhone - Safari',
      userAgent: IPHONE,
      location: 'IN',
    });
  });

  it('rejects unsigned or forged device cookies and issues a fresh signed cookie', () => {
    const { service } = setup();
    const forged = service.identify(
      request({ headers: { cookie: `${DEVICE_COOKIE}=${DEVICE_ID}` } }),
    );
    const badSig = service.identify(
      request({ headers: { cookie: `${DEVICE_COOKIE}=${DEVICE_ID}.${'A'.repeat(43)}` } }),
    );
    const unknown = service.identify(
      request({ sourceIp: '', headers: { 'cloudfront-viewer-country': 'XYZ' } }),
    );

    expect(forged).toMatchObject({
      key: 'ip#203.0.113.10',
      ipKey: 'ip#203.0.113.10',
      keys: ['ip#203.0.113.10'],
      deviceType: 'Unknown device - Unknown browser',
    });
    expect(forged.newDeviceCookie).toMatch(/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(verifyDeviceCookie(forged.newDeviceCookie, SECRET)).toBeDefined();
    expect(badSig.newDeviceCookie).toBeDefined();
    expect(unknown).toMatchObject({ key: 'ip#unknown', ipAddress: 'unknown', location: 'unknown' });
  });

  it('groups IPv6 addresses into their /64 prefix and unwraps IPv4-mapped IPv6', () => {
    expect(normalizeIpKey('2001:db8:abcd:12::42')).toBe('ip#2001:0db8:abcd:0012::/64');
    expect(normalizeIpKey('::ffff:203.0.113.10')).toBe('ip#203.0.113.10');
    expect(normalizeIpKey('')).toBe('ip#unknown');
  });

  it.each([
    [IPHONE, 'iPhone - Safari'],
    [
      'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1',
      'iPad - Chrome',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
      'Android phone - Chrome',
    ],
    [
      'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Android tablet - Chrome',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0',
      'Windows PC - Edge',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:120.0) Gecko/20100101 Firefox/120.0',
      'Mac - Firefox',
    ],
    [
      'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      'Chromebook - Chrome',
    ],
    [
      'Mozilla/5.0 (X11; Linux x86_64; rv:120.0) Gecko/20100101 Firefox/120.0',
      'Linux PC - Firefox',
    ],
    ['python-requests/2.31.0', 'Unknown device - Script'],
    ['curl/8.4.0', 'Unknown device - Script'],
  ])('describes %s as %s', (userAgent, expected) => {
    expect(deviceTypeOf(userAgent)).toBe(expected);
  });

  it('keeps the device cookie on this site only, out of reach of scripts, for 400 days', () => {
    expect(deviceCookie(SIGNED_COOKIE)).toBe(
      `__Host-amylase_device=${SIGNED_COOKIE}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`,
    );
  });
});

describe('device and IP blocking', () => {
  it('blocks both device and IP for 10 minutes after more than 5 failed sign-ins, then lets them back', async () => {
    const { devices, clock, log, service, identity, failTimes } = setup();

    const results = await failTimes(6);

    expect(results.slice(0, 5).every((result) => result.allowed)).toBe(true);
    expect(results[5]).toEqual({ allowed: false, permanent: false, retryAfterMinutes: 10 });
    expect(devices.devices.get(identity.key)).toMatchObject({
      status: 'blocked',
      blockCount: 1,
      failedAttempts: 0,
      blockedUntil: '2026-11-02T10:10:00.000Z',
      details: {
        username: 'researcher',
        ipAddress: '203.0.113.10',
        deviceType: 'iPhone - Safari',
        location: 'IN',
        reason: 'failed sign-in',
      },
    });
    expect(devices.devices.get(identity.ipKey)).toMatchObject({ status: 'blocked', blockCount: 1 });
    expect(log.event).toHaveBeenCalledWith(
      'device-blocked',
      expect.objectContaining({ deviceKey: identity.key, blockCount: 1, username: 'researcher' }),
    );

    // A script rotating cookies from the same IP is still blocked via the IP strike count.
    const rotated = service.identify(
      request({
        headers: { cookie: `${DEVICE_COOKIE}=${signDeviceId('Zbcdefghijklmnopqrstuv', SECRET)}` },
      }),
    );
    expect(await service.check(rotated)).toEqual({
      allowed: false,
      permanent: false,
      retryAfterMinutes: 10,
    });

    clock.advanceMinutes(4);
    expect(await service.check(identity)).toEqual({
      allowed: false,
      permanent: false,
      retryAfterMinutes: 6,
    });

    clock.advanceMinutes(7);
    expect(await service.check(identity)).toEqual({ allowed: true });
  });

  it('blacklists a cookie-identified device permanently on its 3rd block, but flags IPs for admin review', async () => {
    const { devices, clock, log, service, identity, failTimes } = setup();

    const first = (await failTimes(6))[5];
    clock.advanceMinutes(11);
    const second = (await failTimes(6))[5];
    clock.advanceMinutes(11);
    const third = (await failTimes(6))[5];

    expect([first, second, third]).toEqual([
      { allowed: false, permanent: false, retryAfterMinutes: 10 },
      { allowed: false, permanent: false, retryAfterMinutes: 10 },
      { allowed: false, permanent: true, retryAfterMinutes: 0 },
    ]);

    expect(devices.devices.get(identity.key)).toMatchObject({ status: 'blacklisted' });
    expect(devices.devices.get(identity.ipKey)).toMatchObject({
      status: 'blocked',
      pendingAdminReview: true,
    });
    expect(log.event).toHaveBeenCalledWith(
      'device-blacklisted',
      expect.objectContaining({ deviceKey: identity.key }),
    );
    expect(log.event).toHaveBeenCalledWith(
      'ip-review-required',
      expect.objectContaining({ deviceKey: identity.ipKey }),
    );

    clock.advanceMinutes(60 * 24 * 365);
    expect(await service.check(identity)).toEqual({
      allowed: false,
      permanent: true,
      retryAfterMinutes: 0,
    });
  });

  it('blocks a device on its third unsafe upload', async () => {
    const { devices, service, identity } = setup();
    const results = [];
    for (let upload = 0; upload < 3; upload += 1) {
      results.push(await service.recordUnsafeUpload(identity, 'researcher', 'script'));
    }

    expect(results.map((result) => result.allowed)).toEqual([true, true, false]);
    expect(devices.devices.get(identity.key)).toMatchObject({
      status: 'blocked',
      details: { reason: 'unsafe upload: script' },
    });
  });

  it('forgets failed sign-ins after a successful one', async () => {
    const { devices, service, identity, failTimes } = setup();
    await failTimes(4);
    await service.recordSuccessfulLogin(identity);
    const results = await failTimes(5);

    expect(results.every((result) => result.allowed)).toBe(true);
    expect(devices.devices.get(identity.key)?.failedAttempts).toBe(5);
  });

  it('never blocks or penalizes shared IPs for a device marked as allowed', async () => {
    const { devices, service, identity, failTimes } = setup();
    devices.set({ deviceKey: 'ip#203.0.113.10', status: 'blacklisted' });
    devices.set({ deviceKey: identity.key, status: 'allowed' });

    const results = await failTimes(12);

    expect(results.every((result) => result.allowed)).toBe(true);
    expect(await service.check(identity)).toEqual({ allowed: true });
    expect(await service.isTrusted(identity)).toBe(true);
  });

  it('refuses every device on a blacklisted IP address', async () => {
    const { devices, service, identity } = setup();
    devices.set({ deviceKey: 'ip#203.0.113.10', status: 'blacklisted' });
    const cookieless = service.identify(request());

    expect(await service.check(identity)).toMatchObject({ allowed: false, permanent: true });
    expect(await service.check(cookieless)).toMatchObject({ allowed: false, permanent: true });
  });

  it('still refuses, without logging a second block, when a parallel request blocked the device first', async () => {
    const { devices, log, failTimes } = setup();
    jest.spyOn(devices, 'block').mockResolvedValue(undefined);

    const results = await failTimes(6);

    expect(results[5]).toEqual({ allowed: false, permanent: false, retryAfterMinutes: 10 });
    expect(log.event).not.toHaveBeenCalledWith('device-blocked', expect.anything());
  });

  it('explains the block to the user', () => {
    expect(blockMessage({ allowed: false, permanent: false, retryAfterMinutes: 1 })).toBe(
      'This device is blocked for 1 more minute after repeated failed sign-ins or unsafe uploads.',
    );
    expect(blockMessage({ allowed: false, permanent: true, retryAfterMinutes: 0 })).toContain(
      'Ask the administrator',
    );
    expect(blockMessage({ allowed: true })).toBe('');
  });
});

describe('DeviceGuard', () => {
  const guardSetup = () => {
    const { devices, service, log } = setup();
    const inner = { handle: jest.fn().mockResolvedValue(jsonResponse(200, { ok: true })) };
    const page = {
      render: jest.fn().mockReturnValue({ statusCode: 403, headers: {}, body: 'blocked page' }),
    };
    return { devices, inner, page, log, guard: new DeviceGuard(inner, service, page, log) };
  };

  it('lets allowed devices through and gives new browsers a signed device cookie', async () => {
    const { guard } = guardSetup();
    const fresh = await guard.handle(request());
    const known = await guard.handle(request({ headers: { cookie: COOKIE } }));

    expect(fresh.statusCode).toBe(200);
    expect(fresh.cookies).toHaveLength(1);
    expect(fresh.cookies?.[0]).toMatch(
      /^__Host-amylase_device=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(known.cookies).toBeUndefined();
  });

  it('answers blocked API calls with JSON and blocked page visits with the blocked page', async () => {
    const { devices, inner, page, log, guard } = guardSetup();
    devices.set({
      deviceKey: `device#${DEVICE_ID}`,
      status: 'blocked',
      blockedUntil: '2026-11-02T10:08:00.000Z',
    });

    const api = await guard.handle(request({ path: '/api/session', headers: { cookie: COOKIE } }));
    const visit = await guard.handle(request({ path: '/experiment', headers: { cookie: COOKIE } }));

    expect(api.statusCode).toBe(403);
    expect(JSON.parse(api.body)).toEqual({
      error:
        'This device is blocked for 8 more minutes after repeated failed sign-ins or unsafe uploads.',
      blocked: true,
    });
    expect(visit.body).toBe('blocked page');
    expect(page.render).toHaveBeenCalledWith(expect.objectContaining({ path: '/experiment' }), {
      allowed: false,
      permanent: false,
      retryAfterMinutes: 8,
    });
    expect(inner.handle).not.toHaveBeenCalled();
    expect(log.event).toHaveBeenCalledWith(
      'blocked-request',
      expect.objectContaining({ path: '/api/session', permanent: false }),
    );
  });

  it('keeps the page assets reachable for blocked devices', async () => {
    const { devices, inner, guard } = guardSetup();
    devices.set({ deviceKey: `device#${DEVICE_ID}`, status: 'blacklisted' });

    const asset = await guard.handle(
      request({ path: '/assets/app.css', headers: { cookie: COOKIE } }),
    );

    expect(asset.statusCode).toBe(200);
    expect(inner.handle).toHaveBeenCalledTimes(1);
  });
});

describe('consoleSecurityLog', () => {
  it('writes one JSON line per event for CloudWatch', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    consoleSecurityLog.event('login-failed', { username: 'a', ipAddress: '203.0.113.10' });

    expect(warn).toHaveBeenCalledWith(
      '{"securityEvent":"login-failed","username":"a","ipAddress":"203.0.113.10"}',
    );
    warn.mockRestore();
  });
});
