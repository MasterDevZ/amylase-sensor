import type { z } from 'zod';
import { CLIENT_HEADER } from './client-header';
import { errorResponse } from './responses';
import type { HttpRequest, HttpResponse, RouteHandler } from './types';

export const MAX_BODY_BYTES = 64 * 1024;

/**
 * CSRF defence in depth on top of SameSite=Strict cookies: every POST must be JSON, carry the app's
 * X-Requested-With header (forcing a CORS preflight cross-site) and, when present, a same-host Origin.
 */
export class JsonPostGuard implements RouteHandler {
  constructor(private readonly inner: RouteHandler) {}

  handle(request: HttpRequest): HttpResponse | Promise<HttpResponse> {
    if (request.method.toUpperCase() !== 'POST') {
      return this.inner.handle(request);
    }
    const origin = request.headers.origin;
    const host = request.headers.host;
    const contentType = (request.headers['content-type'] ?? '').toLowerCase();
    const sameOrigin = origin === undefined || (host !== undefined && origin === `https://${host}`);

    if (
      !contentType.startsWith('application/json') ||
      request.headers['x-requested-with'] !== CLIENT_HEADER ||
      !sameOrigin
    ) {
      return errorResponse(403, 'Request rejected.');
    }

    if (Buffer.byteLength(request.body ?? '', 'utf8') > MAX_BODY_BYTES) {
      return errorResponse(413, 'Request is too large.');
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
      response: errorResponse(400, 'The request body must be valid JSON.'),
    };
  }

  const result = schema.safeParse(json);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` (${issue.path.join('.')})` : '';
    return {
      ok: false,
      response: errorResponse(
        400,
        `Invalid request${where}: ${issue?.message ?? 'unknown problem'}`,
      ),
    };
  }

  return { ok: true, value: result.data as z.output<S> };
};
