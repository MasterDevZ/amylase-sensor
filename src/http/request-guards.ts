import type { z } from 'zod';
import { CLIENT_HEADER } from './client-header';
import { errorResponse } from './responses';
import type { HttpRequest, HttpResponse, RouteHandler } from './types';

export const MAX_BODY_BYTES = 64 * 1024;

export const resolvePublicHost = (
  request: HttpRequest,
  originVerifySecret?: string,
): string | undefined => {
  const verifiedProxyHost =
    originVerifySecret !== undefined &&
    originVerifySecret !== '' &&
    request.headers['x-origin-verify'] === originVerifySecret
      ? request.headers['x-public-host']
      : undefined;
  return verifiedProxyHost ?? request.headers.host;
};

/**
 * CSRF defence in depth on top of SameSite=Strict cookies: every POST must be JSON, carry the app's
 * X-Requested-With header (forcing a CORS preflight cross-site) and, when present, a same-host Origin.
 */
export class JsonPostGuard implements RouteHandler {
  constructor(
    private readonly inner: RouteHandler,
    private readonly options: {
      readonly publicOrigin?: string;
      readonly originVerifySecret?: string;
    } = {},
  ) {}

  handle(request: HttpRequest): HttpResponse | Promise<HttpResponse> {
    if (request.method.toUpperCase() !== 'POST') {
      return this.inner.handle(request);
    }
    const origin = request.headers.origin;
    const host = resolvePublicHost(request, this.options.originVerifySecret);
    const contentType = (request.headers['content-type'] ?? '').toLowerCase();
    const expectedOrigin =
      this.options.publicOrigin ?? (host !== undefined ? `https://${host}` : undefined);
    const sameOrigin =
      origin === undefined ||
      (expectedOrigin !== undefined && origin === expectedOrigin) ||
      (host !== undefined && origin === `https://${host}`);

    if (
      !contentType.startsWith('application/json') ||
      request.headers['x-requested-with'] !== CLIENT_HEADER ||
      !sameOrigin
    ) {
      return errorResponse(
        403,
        'That action could not be completed. Please refresh the page and try again.',
      );
    }

    if (Buffer.byteLength(request.body ?? '', 'utf8') > MAX_BODY_BYTES) {
      return errorResponse(413, 'That submission is too large. Please try sending less data.');
    }

    return this.inner.handle(request);
  }
}

export type ParsedBody<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly response: HttpResponse };

/** Parses and validates a JSON body, turning any problem into a 400 response. */
export const parseBody = <S extends z.ZodTypeAny>(
  request: HttpRequest,
  schema: S,
): ParsedBody<z.output<S>> => {
  let json: unknown;
  try {
    json = JSON.parse(request.body ?? '');
  } catch {
    return {
      ok: false,
      response: errorResponse(
        400,
        'We could not read what was sent. Please refresh the page and try again.',
      ),
    };
  }

  const result = schema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const raw = issue?.message ?? '';
    const isGenericZod =
      raw === '' || /^(Invalid input|Too small:|Too big:|Expected |Required)/i.test(raw);
    return {
      ok: false,
      response: errorResponse(
        400,
        isGenericZod ? 'Please check what you entered and try again.' : raw,
      ),
    };
  }

  return { ok: true, value: result.data as z.output<S> };
};
