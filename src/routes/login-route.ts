import type { AuthService } from '../auth/auth-service';
import { sessionCookie } from '../auth/session-token';
import { normalizeUsername } from '../auth/users';
import { parseBody } from '../http/request-guards';
import { errorResponse, jsonResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import { blockMessage, type DeviceAccessService } from '../security/device-access';
import type { SecurityLog } from '../security/security-log';
import { cookiePath } from './authenticated';
import { loginSchema } from './request-schemas';

const validTimeZone = (timeZone: string | undefined): string => {
  if (timeZone === undefined) {
    return 'UTC';
  }
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
};

/** POST /api/login - checks the credentials and starts a new 60-minute experiment. */
export class LoginRoute implements RouteHandler {
  constructor(
    private readonly auth: Pick<AuthService, 'login'>,
    private readonly devices: Pick<
      DeviceAccessService,
      'identify' | 'recordFailedLogin' | 'recordSuccessfulLogin'
    >,
    private readonly log: SecurityLog,
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const body = parseBody(request, loginSchema);
    if (!body.ok) {
      return body.response;
    }

    const device = this.devices.identify(request);
    const username = normalizeUsername(body.value.username).slice(0, 64);
    const result = await this.auth.login(body.value.username, body.value.password, {
      timeZone: validTimeZone(body.value.timeZone),
      userAgent: (request.headers['user-agent'] ?? 'unknown').slice(0, 300),
    });

    const where = {
      username,
      ipAddress: device.ipAddress,
      deviceType: device.deviceType,
      location: device.location,
    };

    if (result.outcome !== 'success') {
      const access = await this.devices.recordFailedLogin(device, username);
      this.log.event(result.outcome === 'locked' ? 'account-locked' : 'login-failed', where);
      if (!access.allowed) {
        return jsonResponse(403, { error: blockMessage(access), blocked: true });
      }
      if (result.outcome === 'locked') {
        return errorResponse(
          429,
          `Too many failed attempts. Try again in ${String(result.retryAfterMinutes)} minutes.`,
        );
      }
      return errorResponse(401, 'Incorrect username or password.');
    }

    await this.devices.recordSuccessfulLogin(device);
    this.log.event('login-succeeded', where);

    const maxAge = Math.max(
      0,
      Math.floor(
        (Date.parse(result.session.expiresAt) - Date.parse(result.session.startedAt)) / 1000,
      ),
    );

    return withCookies(
      jsonResponse(200, {
        sessionId: result.session.sessionId,
        expiresAt: result.session.expiresAt,
      }),
      [sessionCookie(result.token, cookiePath(request.stage), maxAge)],
    );
  }
}
