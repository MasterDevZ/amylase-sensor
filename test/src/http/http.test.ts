import { z } from 'zod';
import { createProxyHandler, toHttpRequest } from '../../../src/http/api-gateway';
import { CLIENT_HEADER } from '../../../src/http/client-header';
import { JsonPostGuard, parseBody } from '../../../src/http/request-guards';
import { jsonResponse, redirectResponse, withCookies } from '../../../src/http/responses';
import { Router } from '../../../src/http/router';
import type { RouteHandler } from '../../../src/http/types';
import { request } from '../support/http';

const echo = (name: string): RouteHandler => ({
  handle: (req) => jsonResponse(200, { name, params: req.params }),
});

const body = (response: { body: string }): unknown => JSON.parse(response.body);

describe('Router', () => {
  const router = new Router(
    [
      { method: 'GET', path: '/', handler: echo('home') },
      { method: 'POST', path: '/api/session/photos/:photoId/complete', handler: echo('complete') },
    ],
    echo('fallback'),
  );

  it('matches literal and parameterised paths', async () => {
    expect(body(await router.handle(request()))).toEqual({ name: 'home', params: {} });
    expect(
      body(
        await router.handle(
          request({ method: 'POST', path: '/api/session/photos/a%20b/complete/' }),
        ),
      ),
    ).toEqual({
      name: 'complete',
      params: { photoId: 'a b' },
    });
  });

  it('falls back for other methods, paths and undecodable parameters', async () => {
    expect(body(await router.handle(request({ method: 'POST' })))).toMatchObject({
      name: 'fallback',
    });
    expect(body(await router.handle(request({ path: '/missing' })))).toMatchObject({
      name: 'fallback',
    });
    expect(
      body(
        await router.handle(
          request({ method: 'POST', path: '/api/session/photos/%E0%A4%A/complete' }),
        ),
      ),
    ).toMatchObject({ name: 'fallback' });
  });
});

describe('API Gateway adapter', () => {
  it('adds the security headers to every response, including redirects', () => {
    for (const response of [jsonResponse(200, {}), redirectResponse('/prod/')]) {
      expect(response.headers).toMatchObject({
        'Cache-Control': 'no-store',
        'Strict-Transport-Security': 'max-age=31536000',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Permissions-Policy': 'geolocation=(), microphone=(), payment=(), usb=()',
      });
    }

    expect(redirectResponse('/prod/')).toMatchObject({
      statusCode: 302,
      headers: { Location: '/prod/' },
    });
  });

  it('maps headers, base64 bodies and the stage', () => {
    const mapped = toHttpRequest({
      httpMethod: 'POST',
      path: '/api/login',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('{"a":1}').toString('base64'),
      isBase64Encoded: true,
      requestContext: { stage: 'prod' },
    });

    expect(mapped).toMatchObject({
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}',
      stage: 'prod',
      query: {},
    });
    expect(toHttpRequest({ httpMethod: 'GET', path: '/', body: null })).toMatchObject({
      body: undefined,
      stage: '',
      headers: {},
    });
    expect(toHttpRequest({ httpMethod: 'POST', path: '/', body: 'raw' }).body).toBe('raw');
  });

  it('uses requestContext.identity.sourceIp and ignores spoofed X-Forwarded-For headers', async () => {
    const handler = createProxyHandler({
      handle: (req) =>
        Promise.resolve(
          withCookies(withCookies(jsonResponse(200, { ip: req.sourceIp }), ['a=1']), ['b=2']),
        ),
    });

    const result = await handler({
      httpMethod: 'GET',
      path: '/',
      headers: { 'X-Forwarded-For': '198.51.100.99' },
      requestContext: { identity: { sourceIp: '203.0.113.9' } },
    });

    expect(result.multiValueHeaders).toEqual({ 'Set-Cookie': ['a=1', 'b=2'] });
    expect(JSON.parse(result.body)).toEqual({ ip: '203.0.113.9' });
  });

  it('logs the request and hides internal errors behind a generic 500', async () => {
    const info = jest.fn();
    const error = jest.fn();
    const failing: RouteHandler = {
      handle: () => {
        throw new Error('secret detail');
      },
    };

    const ok = await createProxyHandler(echo('x'), { info, error })({
      httpMethod: 'GET',
      path: '/',
      requestContext: { stage: 'prod', identity: { sourceIp: '203.0.113.7' } },
    });
    const failed = await createProxyHandler(failing, { info, error })({
      httpMethod: 'GET',
      path: '/',
      requestContext: { stage: 'prod', identity: { sourceIp: '203.0.113.7' } },
    });

    expect(ok.statusCode).toBe(200);
    expect(info).toHaveBeenCalledWith('Request handled', {
      method: 'GET',
      path: '/',
      statusCode: 200,
      sourceIp: '203.0.113.7',
    });
    expect(failed).toMatchObject({ statusCode: 500 });
    expect(failed.body).not.toContain('secret');
    expect(error).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith('Request handled', {
      method: 'GET',
      path: '/',
      statusCode: 500,
      sourceIp: '203.0.113.7',
    });
  });
});

describe('JsonPostGuard', () => {
  const guard = new JsonPostGuard(echo('inner'));
  const post = (headers: Record<string, string>, payload = '{}') =>
    guard.handle(
      request({
        method: 'POST',
        headers: { host: 'app.test', ...headers },
        body: payload,
      }),
    );
  const valid = {
    'content-type': 'application/json',
    'x-requested-with': CLIENT_HEADER,
  };

  it('passes safe GETs and same-site JSON POSTs through to the inner handler', async () => {
    expect((await guard.handle(request())).statusCode).toBe(200);
    expect((await post(valid)).statusCode).toBe(200);
    expect((await post({ ...valid, origin: 'https://app.test' })).statusCode).toBe(200);
  });

  it('accepts verified CloudFront x-public-host only when x-origin-verify matches', async () => {
    const cfGuard = new JsonPostGuard(echo('inner'), { originVerifySecret: 'cf-secret' });
    expect(
      (
        await cfGuard.handle(
          request({
            method: 'POST',
            headers: {
              ...valid,
              host: 'abc.execute-api.us-east-1.amazonaws.com',
              'x-public-host': 'd123.cloudfront.net',
              'x-origin-verify': 'cf-secret',
              origin: 'https://d123.cloudfront.net',
            },
            body: '{}',
          }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await cfGuard.handle(
          request({
            method: 'POST',
            headers: {
              ...valid,
              host: 'abc.execute-api.us-east-1.amazonaws.com',
              'x-public-host': 'evil.cloudfront.net',
              origin: 'https://evil.cloudfront.net',
            },
            body: '{}',
          }),
        )
      ).statusCode,
    ).toBe(403);
  });

  it('rejects form posts, missing app headers, other origins and oversized bodies', async () => {
    expect(
      (await post({ ...valid, 'content-type': 'application/x-www-form-urlencoded' })).statusCode,
    ).toBe(403);
    expect((await post({ 'content-type': 'application/json' })).statusCode).toBe(403);
    expect((await post({ ...valid, origin: 'https://evil.test' })).statusCode).toBe(403);
    expect((await post(valid, 'x'.repeat(70 * 1024))).statusCode).toBe(413);
  });
});

describe('parseBody', () => {
  const schema = z.object({ name: z.string().min(2), count: z.number().default(1) });

  it('returns validated data with defaults applied', () => {
    expect(parseBody(request({ body: '{"name":"ab"}' }), schema)).toEqual({
      ok: true,
      value: { name: 'ab', count: 1 },
    });
  });

  it('turns invalid JSON or invalid data into a friendly 400 response', () => {
    const notJson = parseBody(request({ body: '{' }), schema);
    const invalid = parseBody(request({ body: '{"name":"a"}' }), schema);
    const wrongRoot = parseBody(request({ body: '[]' }), schema);

    expect(!notJson.ok && notJson.response.statusCode).toBe(400);
    expect(!invalid.ok && invalid.response.statusCode).toBe(400);
    expect(!invalid.ok && invalid.response.body).not.toContain('Too small:');
    expect(!wrongRoot.ok && wrongRoot.response.statusCode).toBe(400);
  });
});
