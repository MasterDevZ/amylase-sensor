import { jsonResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import {
  blockMessage,
  deviceCookie,
  type AccessDecision,
  type DeviceAccessService,
} from './device-access';
import type { SecurityLog } from './security-log';

export interface BlockedPageRenderer {
  render(request: HttpRequest, decision: AccessDecision): HttpResponse;
}

const firstSegment = (path: string): string =>
  path.split('/').find((segment) => segment !== '') ?? '';

/**
 * Runs before every route: refuses blocked or blacklisted devices (a page for browsers, JSON for the
 * API) and gives new browsers their signed device cookie. Static assets stay reachable so the page can render.
 */
export class DeviceGuard implements RouteHandler {
  constructor(
    private readonly inner: RouteHandler,
    private readonly devices: Pick<DeviceAccessService, 'identify' | 'check'>,
    private readonly blockedPage: BlockedPageRenderer,
    private readonly log: SecurityLog,
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const identity = this.devices.identify(request);
    const first = firstSegment(request.path);
    const decision: AccessDecision =
      first === 'assets' ? { allowed: true } : await this.devices.check(identity);
    let response: HttpResponse;
    if (decision.allowed) {
      response = await this.inner.handle(request);
    } else {
      this.log.event('blocked-request', {
        deviceKey: identity.key,
        ipAddress: identity.ipAddress,
        method: request.method,
        path: request.path,
        permanent: decision.permanent,
      });
      response =
        first === 'api'
          ? jsonResponse(403, { error: blockMessage(decision), blocked: true })
          : this.blockedPage.render(request, decision);
    }

    return identity.newDeviceCookie === undefined
      ? response
      : withCookies(response, [deviceCookie(identity.newDeviceCookie)]);
  }
}
