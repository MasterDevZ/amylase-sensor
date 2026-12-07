import type { SessionAuthenticator } from '../auth/auth-service';
import { expiredSessionCookie } from '../auth/session-token';
import { errorResponse, htmlResponse, redirectResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import { blockMessage, type AccessDecision } from '../security/device-access';
import type { BlockedPageRenderer } from '../security/device-guard';
import { cookiePath } from './authenticated';
import { contentSecurityPolicy, type AssetSource } from './static-assets-route';

export type PageName = 'login' | 'experiment';

const STAGE_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Address of a page in this API stage, or undefined when the stage name is unsafe to echo back. */
export const pagePath = (stage: string, page: PageName, basePath?: string): string | undefined => {
  if (basePath !== undefined && basePath !== '') {
    return `${basePath}${page === 'login' ? '' : 'experiment'}`;
  }
  return STAGE_PATTERN.test(stage)
    ? `${cookiePath(stage)}${page === 'login' ? '' : 'experiment'}`
    : undefined;
};

/**
 * GET / (sign-in) and GET /experiment. Visitors without a valid sign-in are always sent to the
 * sign-in page, so the experiment page cannot be opened directly.
 */
export class PageRoute implements RouteHandler {
  constructor(
    private readonly page: PageName,
    private readonly assets: AssetSource,
    private readonly authenticator: SessionAuthenticator,
    private readonly bucketHosts: readonly string[],
    private readonly basePath?: string,
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const login = pagePath(request.stage, 'login', this.basePath);
    const experiment = pagePath(request.stage, 'experiment', this.basePath);
    const html = this.assets.read('index.html');
    if (login === undefined || experiment === undefined || html === undefined) {
      return errorResponse(500, 'The web app is not available.');
    }

    const signedIn = (await this.authenticator.authenticate(request.headers.cookie)) !== undefined;
    if (this.page === 'experiment' && !signedIn) {
      return withCookies(redirectResponse(login), [expiredSessionCookie(login)]);
    }
    if (this.page === 'login' && signedIn) {
      return redirectResponse(experiment);
    }

    return htmlResponse(
      200,
      html
        .replaceAll('__BASE_HREF__', login)
        .replaceAll('__PAGE__', this.page)
        .replaceAll('__DETAIL__', ''),
      contentSecurityPolicy(this.bucketHosts),
    );
  }
}

/** The page shown (with status 403) to a blocked or blacklisted device. */
export class BlockedPage implements BlockedPageRenderer {
  constructor(
    private readonly assets: AssetSource,
    private readonly bucketHosts: readonly string[],
    private readonly basePath?: string,
  ) {}

  render(request: HttpRequest, decision: AccessDecision): HttpResponse {
    const login = pagePath(request.stage, 'login', this.basePath);
    const html = this.assets.read('index.html');
    if (login === undefined || html === undefined || decision.allowed) {
      return errorResponse(403, blockMessage(decision));
    }

    const detail = decision.permanent
      ? 'permanent'
      : `minutes:${String(decision.retryAfterMinutes)}`;
    return htmlResponse(
      403,
      html
        .replaceAll('__BASE_HREF__', login)
        .replaceAll('__PAGE__', 'blocked')
        .replaceAll('__DETAIL__', detail),
      contentSecurityPolicy(this.bucketHosts),
    );
  }
}
