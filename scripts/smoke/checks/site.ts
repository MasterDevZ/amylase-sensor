import { randomBytes } from 'node:crypto';
import { ScryptPasswordHasher } from '../../../src/auth/password-hasher';
import { MAX_BODY_BYTES } from '../../../src/http/request-guards';
import { DEFAULT_DEVICE_RULES } from '../../../src/security/device-access';
import { describeItem } from '../aws';
import { readJson, send } from '../browser';
import type { SmokeContext } from '../context';
import { BLOCK_TEST_USERNAME, EVIL_ORIGIN, IPHONE_SAFARI } from '../fixtures';
import { expect } from '../runner';

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'strict-transport-security': 'max-age=31536000',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'geolocation=(), microphone=(), payment=(), usb=()',
};

/** Pages, assets and the API's security baseline, before signing in. */
export const siteChecks = async (ctx: SmokeContext): Promise<void> => {
  const { runner, base, basePath, browser } = ctx;
  const url = (route: string): URL => new URL(route, base);

  await runner.check(
    'Sign-in page is served through the CloudFront edge with a strict CSP and security headers',
    async () => {
      const response = await send(base);
      const html = await response.text();
      const csp = response.headers.get('content-security-policy') ?? '';
      expect(
        response.status === 200 && html.includes('data-page="login"'),
        `page returned ${String(response.status)}`,
      );
      expect(
        csp.includes("default-src 'none'") && csp.includes(ctx.outputs.BucketName),
        'CSP is missing or does not allow uploads to the bucket',
      );
      expect(
        /(^|;)\s*script-src 'self'\s*(;|$)/.test(csp) &&
          !csp.includes('unsafe-inline') &&
          !csp.includes('unsafe-eval'),
        `CSP allows inline or evaluated scripts: ${csp}`,
      );
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
        expect(
          response.headers.get(name) === value,
          `${name} is ${String(response.headers.get(name))}`,
        );
      }
      const via = response.headers.get('via') ?? '';
      const pop = response.headers.get('x-amz-cf-pop') ?? '';
      expect(via.includes('cloudfront') || pop !== '', 'not served through CloudFront');
      return `edge location ${pop === '' ? via : pop}`;
    },
  );

  await runner.check(
    'Script, stylesheet, icon and illustration are served; versioned ones are cached for a year',
    async () => {
      for (const asset of ['app.js', 'app.css', 'icon.svg', 'hero.svg']) {
        const response = await send(url(`assets/${asset}`));
        expect(response.status === 200, `assets/${asset} returned ${String(response.status)}`);
      }
      const html = await (await send(base)).text();
      const versioned = [...html.matchAll(/assets\/[\w.-]+\?v=[0-9a-f]{12}/g)].map((m) => m[0]);
      expect(versioned.length >= 3, `page links ${String(versioned.length)} versioned assets`);
      for (const asset of versioned) {
        const response = await send(url(asset));
        expect(
          response.headers.get('cache-control') === 'public, max-age=31536000, immutable',
          `${asset} cache-control is ${String(response.headers.get('cache-control'))}`,
        );
      }
      const traversal = await send(url('assets/..%2F..%2Fhandler.js'));
      expect(
        traversal.status >= 400 && traversal.status < 500,
        `path traversal returned ${String(traversal.status)}`,
      );
      return `${String(versioned.length)} versioned assets; traversal attempt ${String(traversal.status)}`;
    },
  );

  await runner.check(
    'Opening any other page without signing in redirects to the sign-in page',
    async () => {
      for (const page of ['experiment', 'results/today']) {
        const response = await send(url(page), { redirect: 'manual' });
        const location = response.headers.get('location');
        expect(
          response.status === 302 && (location === basePath || location === base),
          `${page} returned ${String(response.status)} -> ${String(location)}`,
        );
      }
      return undefined;
    },
  );

  await runner.check(
    'API answers with security headers, no-store caching and no CORS access for other sites',
    async () => {
      const response = await browser.request('GET', 'api/session', undefined, {
        Origin: EVIL_ORIGIN,
      });
      const preflight = await send(url('api/login'), {
        method: 'OPTIONS',
        headers: {
          Origin: EVIL_ORIGIN,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,x-requested-with',
        },
      });
      expect(response.status === 401, `anonymous API call returned ${String(response.status)}`);
      expect(
        response.headers.get('content-type') === 'application/json; charset=utf-8',
        `content-type is ${String(response.headers.get('content-type'))}`,
      );
      for (const name of [
        'cache-control',
        'strict-transport-security',
        'x-content-type-options',
        'x-frame-options',
      ]) {
        expect(
          response.headers.get(name) === SECURITY_HEADERS[name],
          `${name} is ${String(response.headers.get(name))}`,
        );
      }
      for (const answer of [response, preflight]) {
        expect(
          answer.headers.get('access-control-allow-origin') === null,
          'the API allows cross-origin access',
        );
      }
      return `preflight from another site: ${String(preflight.status)}`;
    },
  );

  await runner.check(
    'API refuses anonymous, cross-site, header-less and wrong-password requests',
    async () => {
      await browser.prime();
      expect(
        (await browser.request('GET', 'api/session')).status === 401,
        'anonymous session was not refused',
      );
      const plainPost = (headers: Record<string, string>): Promise<Response> =>
        send(url('api/login'), { method: 'POST', headers, body: '{}' });
      expect(
        (await plainPost({ 'Content-Type': 'text/plain' })).status === 403,
        'form-style POST was not refused',
      );
      expect(
        (await plainPost({ 'Content-Type': 'application/json' })).status === 403,
        "a JSON POST without the app's own header was not refused",
      );
      expect(
        (
          await browser.request(
            'POST',
            'api/login',
            { username: ctx.username, password: 'x' },
            { Origin: EVIL_ORIGIN },
          )
        ).status === 403,
        'a cross-site POST was not refused',
      );
      expect(
        (await browser.request('POST', 'api/login', { username: 'nobody', password: 'wrong' }))
          .status === 401,
        'wrong password was not refused',
      );
      return undefined;
    },
  );

  await runner.check(
    'API rejects malformed, oversized, unsafe and unexpected requests',
    async () => {
      const statusOf =
        (method: string, route: string, body?: unknown) => async (): Promise<number> =>
          (await browser.request(method, route, body)).status;
      const oversized = MAX_BODY_BYTES + 6 * 1024;
      // 403 means the stack's AWS WAF refused the request before the app saw it.
      const expectations: [string, () => Promise<number>, (status: number) => boolean][] = [
        ['malformed JSON', statusOf('POST', 'api/login', '{"username":'), (s) => s === 400],
        [
          `a ${String(Math.round(oversized / 1024))} KB body`,
          statusOf('POST', 'api/login', { pad: 'x'.repeat(oversized) }),
          (s) => s === 413 || s === 403,
        ],
        [
          'script in the username',
          statusOf('POST', 'api/login', { username: '<script>alert(1)</script>', password: 'x' }),
          (s) => s === 400 || s === 403,
        ],
        ['an unknown API path', statusOf('GET', 'api/admin/users'), (s) => s === 404],
        ['PUT', statusOf('PUT', 'api/login', {}), (s) => s >= 400 && s < 500],
        ['DELETE', statusOf('DELETE', 'api/session'), (s) => s >= 400 && s < 500],
        ['signed-out photo upload', statusOf('POST', 'api/session/photos', {}), (s) => s === 401],
        ['signed-out finish', statusOf('POST', 'api/session/finish', {}), (s) => s === 401],
        ['signed-out logout', statusOf('POST', 'api/logout', {}), (s) => s === 401],
      ];
      const statuses: string[] = [];
      for (const [name, sendIt, ok] of expectations) {
        const status = await sendIt();
        expect(ok(status), `${name} returned ${String(status)}`);
        statuses.push(`${name} ${String(status)}`);
      }
      return statuses.join(', ');
    },
  );

  await runner.check(
    'A user outside the allow-list is refused even with the right password',
    async () => {
      const outsider = `smoke-${randomBytes(4).toString('hex')}`;
      const outsiderPassword = randomBytes(24).toString('base64url');
      await ctx.aws.addUser({
        username: outsider,
        passwordHash: await new ScryptPasswordHasher().hash(outsiderPassword),
        createdAt: new Date().toISOString(),
        failedAttempts: 0,
      });
      try {
        const response = await (
          await ctx.newBrowser().prime()
        ).request('POST', 'api/login', { username: outsider, password: outsiderPassword });
        expect(response.status === 401, `outsider sign-in returned ${String(response.status)}`);
      } finally {
        await ctx.aws.removeTemporaryUser(outsider);
      }
      return undefined;
    },
  );

  const { maxFailedAttempts, blockMinutes } = DEFAULT_DEVICE_RULES;
  await runner.check(
    `More than ${String(maxFailedAttempts)} wrong passwords block the device for ${String(blockMinutes)} minutes and record it for the administrator`,
    async () => {
      const attacker = await ctx.newBrowser(IPHONE_SAFARI).prime();
      const statuses: number[] = [];
      let last: { error?: string; blocked?: boolean } = {};
      for (let attempt = 1; attempt <= maxFailedAttempts + 1; attempt += 1) {
        const response = await attacker.request('POST', 'api/login', {
          username: BLOCK_TEST_USERNAME,
          password: 'not-the-password',
        });
        statuses.push(response.status);
        last = await readJson<typeof last>(response, `sign-in attempt ${String(attempt)}`);
      }
      expect(
        statuses.join(',') === `${'401,'.repeat(maxFailedAttempts)}403`,
        `sign-in answers were ${statuses.join(',')}`,
      );
      expect(
        last.blocked === true &&
          (last.error ?? '').includes(`blocked for ${String(blockMinutes)} more minutes`),
        `block message was ${String(last.error)}`,
      );
      const page = await attacker.request('GET', '');
      const html = await page.text();
      expect(
        page.status === 403 &&
          html.includes('data-page="blocked"') &&
          html.includes(`data-detail="minutes:${String(blockMinutes)}"`),
        `blocked device got page status ${String(page.status)}`,
      );
      const api = await attacker.request('GET', 'api/session');
      expect(api.status === 403, `blocked device got API status ${String(api.status)}`);
      const asset = await attacker.request('GET', 'assets/app.css');
      expect(asset.status === 200, 'blocked page cannot load its stylesheet');
      const item = await ctx.aws.deviceItem(attacker.deviceId);
      expect(
        item?.status === 'blocked' &&
          item.blockCount === 1 &&
          item.deviceType === 'iPhone - Safari' &&
          item.usernames?.has(BLOCK_TEST_USERNAME) === true &&
          (item.ipAddress ?? '') !== '',
        `device record is ${describeItem(item)}`,
      );
      const other = await ctx.newBrowser().prime();
      expect(
        (await other.request('GET', 'api/session')).status === 403,
        'another browser on the same IP was not blocked after IP strikes reached the threshold',
      );
      if (item.ipAddress !== undefined) {
        ctx.state.testIps.push(item.ipAddress);
        await ctx.aws.deleteIpRecord(item.ipAddress);
      }
      return `blocked until ${String(item.blockedUntil)}, ${item.deviceType}, IP ${String(item.ipAddress)}, location ${String(item.location)}`;
    },
  );
};
