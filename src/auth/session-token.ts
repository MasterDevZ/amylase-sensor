import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'amylase_session';
export const HOST_SESSION_COOKIE = '__Host-amylase_session';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface SessionToken {
  readonly sessionId: string;
  readonly secret: string;
}

export const createSecret = (): string => randomBytes(32).toString('base64url');

export const hashSecret = (secret: string): string =>
  createHash('sha256').update(secret).digest('base64url');

export const secretMatches = (secret: string, expectedHash: string): boolean => {
  const actual = Buffer.from(hashSecret(secret));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
};

export const formatToken = ({ sessionId, secret }: SessionToken): string =>
  `${sessionId}.${secret}`;

export const parseToken = (value: string | undefined): SessionToken | undefined => {
  const [sessionId, secret, ...rest] = (value ?? '').split('.');
  if (rest.length > 0 || sessionId === undefined || secret === undefined) {
    return undefined;
  }
  return UUID_PATTERN.test(sessionId) && SECRET_PATTERN.test(secret)
    ? { sessionId, secret }
    : undefined;
};

export const parseCookies = (header: string | undefined): ReadonlyMap<string, string> => {
  const cookies = new Map<string, string>();
  for (const part of (header ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator > 0) {
      const name = part.slice(0, separator).trim();
      if (!cookies.has(name)) {
        cookies.set(name, part.slice(separator + 1).trim());
      }
    }
  }
  return cookies;
};

/** Uses the __Host- cookie prefix whenever served at the root path. */
export const sessionCookieName = (path: string): string =>
  path === '/' ? HOST_SESSION_COOKIE : SESSION_COOKIE;

export const parseSessionCookie = (cookieHeader: string | undefined): SessionToken | undefined => {
  const cookies = parseCookies(cookieHeader);
  return parseToken(cookies.get(HOST_SESSION_COOKIE) ?? cookies.get(SESSION_COOKIE));
};

export const sessionCookie = (token: string, path: string, maxAgeSeconds: number): string =>
  `${sessionCookieName(path)}=${token}; Path=${path}; Max-Age=${String(maxAgeSeconds)}; HttpOnly; Secure; SameSite=Strict`;

export const expiredSessionCookie = (path: string): string =>
  `${sessionCookieName(path)}=; Path=${path}; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
