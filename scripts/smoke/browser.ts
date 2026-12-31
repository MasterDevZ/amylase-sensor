import { CLIENT_HEADER } from '../../src/http/client-header';
import { DEVICE_COOKIE } from '../../src/security/device-access';
import { describeError, expect } from './runner';

const REQUEST_SECONDS = 20;

/** fetch with a time limit; errors name the request (never the query string, which may hold a signature). */
export const send = async (
  url: URL | string,
  init: RequestInit = {},
  seconds = REQUEST_SECONDS,
): Promise<Response> => {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(seconds * 1000) });
  } catch (error) {
    const what = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`${what}: no answer within ${String(seconds)} s`, { cause: error });
    }
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
    throw new Error(`${what}: ${describeError(error)}${cause === '' ? '' : ` (${cause})`}`, {
      cause: error,
    });
  }
};

const summarise = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 160);

/** The app always answers JSON; anything else (such as an AWS WAF or API Gateway error page) is called out. */
export const parseJson = (text: string, what: string, status: number): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(
      `${what}: expected JSON from the app, got ${String(status)} "${summarise(text)}"${
        status === 403 ? ' - refused by the AWS WAF or API Gateway before reaching the app' : ''
      }`,
    );
  }
};

export const readJson = async <T>(response: Response, what: string): Promise<T> =>
  parseJson(await response.text(), what, response.status) as T;

/** A presigned S3 download link must expire within `maxSeconds`, and the file must stay private without it. */
export const expectTemporaryLink = async (url: string, maxSeconds: number): Promise<number> => {
  const link = new URL(url);
  const lifetime = Number(link.searchParams.get('X-Amz-Expires'));
  expect(
    link.searchParams.has('X-Amz-Signature') && lifetime > 0 && lifetime <= maxSeconds,
    `the download link lasts ${String(lifetime)} s (limit ${String(maxSeconds)} s)`,
  );
  const unsigned = await send(`${link.origin}${link.pathname}`);
  expect(
    unsigned.status === 403,
    `the report without the link's signature returned ${String(unsigned.status)}`,
  );
  return lifetime;
};

/** A minimal browser: keeps its cookies (sign-in and device) between requests, like Safari does. */
export class Browser {
  private readonly jar = new Map<string, string>();
  /** Every Set-Cookie header received, for checking the cookie flags. */
  readonly setCookies: string[] = [];

  constructor(
    private readonly base: string,
    private readonly userAgent = 'AmylaseSmokeTest/1.0 (node)',
  ) {}

  get deviceId(): string | undefined {
    return this.jar.get(DEVICE_COOKIE);
  }

  cookie(name: string): string | undefined {
    return this.jar.get(name);
  }

  /** The most recent Set-Cookie header for `name`. */
  lastSetCookie(name: string): string | undefined {
    return [...this.setCookies].reverse().find((header) => header.startsWith(`${name}=`));
  }

  /** Opens the sign-in page once so the site issues this browser its device cookie. */
  async prime(): Promise<this> {
    await (await this.request('GET', '')).text();
    expect(this.deviceId !== undefined, 'the site did not issue a device cookie');
    return this;
  }

  async request(
    method: string,
    route: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    const cookie = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    const response = await send(new URL(route, this.base), {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': this.userAgent,
        ...(method === 'POST'
          ? { 'Content-Type': 'application/json', 'X-Requested-With': CLIENT_HEADER }
          : {}),
        ...(cookie === '' ? {} : { Cookie: cookie }),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    for (const header of response.headers.getSetCookie()) {
      this.setCookies.push(header);
      const pair = header.split(';')[0] ?? '';
      const name = pair.slice(0, pair.indexOf('='));
      const value = pair.slice(pair.indexOf('=') + 1);
      if (/;\s*Max-Age=0\b/i.test(header) || value === '') {
        this.jar.delete(name);
      } else {
        this.jar.set(name, value);
      }
    }
    return response;
  }

  async json<T>(method: string, route: string, expected: number, body?: unknown): Promise<T> {
    const response = await this.request(method, route, body);
    const text = await response.text();
    expect(
      response.status === expected,
      `${method} ${route}: expected ${String(expected)}, got ${String(response.status)} "${summarise(text)}"`,
    );
    return parseJson(text, `${method} ${route}`, response.status) as T;
  }
}
