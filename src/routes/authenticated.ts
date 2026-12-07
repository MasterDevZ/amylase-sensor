import type { SessionAuthenticator } from '../auth/auth-service';
import { expiredSessionCookie } from '../auth/session-token';
import { errorResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import type { SessionRecord } from '../sessions/types';

export interface AuthenticatedRouteHandler {
  handle(request: HttpRequest, session: SessionRecord): HttpResponse | Promise<HttpResponse>;
}

export const cookiePath = (stage: string, basePath?: string): string =>
  basePath !== undefined && basePath !== '' ? basePath : stage === '' ? '/' : `/${stage}/`;

/** Resolves the caller's session from its cookie, answering 401 when there is no valid session. */
export class Authenticated implements RouteHandler {
  constructor(
    private readonly authenticator: SessionAuthenticator,
    private readonly inner: AuthenticatedRouteHandler,
    private readonly basePath?: string,
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const session = await this.authenticator.authenticate(request.headers.cookie);
    if (session === undefined) {
      return withCookies(errorResponse(401, 'Your sign-in has ended. Please sign in again.'), [
        expiredSessionCookie(cookiePath(request.stage, this.basePath)),
      ]);
    }
    return this.inner.handle(request, session);
  }
}
