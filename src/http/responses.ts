import type { HttpResponse } from './types';

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), payment=(), usb=()',
} as const;

export const jsonResponse = (
  statusCode: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): HttpResponse => ({
  statusCode,
  headers: {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  },
  body: JSON.stringify(body),
});

export const errorResponse = (
  statusCode: number,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): HttpResponse => jsonResponse(statusCode, { error: message }, headers);

export const htmlResponse = (
  statusCode: number,
  body: string,
  contentSecurityPolicy: string,
): HttpResponse => ({
  statusCode,
  headers: {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': contentSecurityPolicy,
  },
  body,
});

export const assetResponse = (
  contentType: string,
  body: string,
  cacheControl = 'no-cache',
): HttpResponse => ({
  statusCode: 200,
  headers: {
    ...SECURITY_HEADERS,
    'Cache-Control': cacheControl,
    'Content-Type': contentType,
    'Content-Security-Policy': "default-src 'none'; sandbox",
  },
  body,
});

export const redirectResponse = (location: string): HttpResponse => ({
  statusCode: 302,
  headers: { ...SECURITY_HEADERS, Location: location },
  body: '',
});

export const withCookies = (response: HttpResponse, cookies: readonly string[]): HttpResponse => ({
  ...response,
  cookies: [...(response.cookies ?? []), ...cookies],
});
