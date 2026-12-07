import { expiredSessionCookie } from '../auth/session-token';
import { parseBody } from '../http/request-guards';
import { errorResponse, jsonResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse } from '../http/types';
import type { DeviceAccessService } from '../security/device-access';
import type { SecurityLog } from '../security/security-log';
import { SessionError, type SessionService } from '../sessions/session-service';
import type { SessionRecord } from '../sessions/types';
import { cookiePath, type AuthenticatedRouteHandler } from './authenticated';
import { photoSchema } from './request-schemas';

const handleSessionErrors = async (action: () => Promise<HttpResponse>): Promise<HttpResponse> => {
  try {
    return await action();
  } catch (error) {
    if (error instanceof SessionError) {
      return errorResponse(error.status, error.message);
    }
    throw error;
  }
};

/** GET /api/session - everything recorded so far in the current session. */
export class SessionStateRoute implements AuthenticatedRouteHandler {
  constructor(private readonly sessions: Pick<SessionService, 'getState'>) {}

  async handle(_request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    return jsonResponse(200, await this.sessions.getState(session));
  }
}

/** POST /api/session/photos - stores a photo's analysis and returns upload links for the image files. */
export class RecordPhotoRoute implements AuthenticatedRouteHandler {
  constructor(private readonly sessions: Pick<SessionService, 'recordPhoto'>) {}

  handle(request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    return handleSessionErrors(async () => {
      const body = parseBody(request, photoSchema);
      if (!body.ok) {
        return body.response;
      }
      return jsonResponse(201, await this.sessions.recordPhoto(session, body.value));
    });
  }
}

/**
 * POST /api/session/photos/:photoId/complete - confirms both image files reached storage and passed
 * the security scan. Unsafe files are quarantined, count against the device and may get it blocked.
 */
export class CompleteUploadRoute implements AuthenticatedRouteHandler {
  constructor(
    private readonly sessions: Pick<SessionService, 'completeUpload'>,
    private readonly devices: Pick<DeviceAccessService, 'identify' | 'recordUnsafeUpload'>,
    private readonly log: SecurityLog,
  ) {}

  handle(request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    return handleSessionErrors(async () => {
      const photoId = request.params.photoId ?? '';
      const outcome = await this.sessions.completeUpload(session, photoId);
      if (outcome.status === 'accepted') {
        return jsonResponse(200, { photo: outcome.photo });
      }

      const device = this.devices.identify(request);
      const reasons = outcome.findings.map((finding) => finding.message);
      const access = await this.devices.recordUnsafeUpload(
        device,
        session.username,
        outcome.findings.map((finding) => finding.code).join(','),
      );
      this.log.event('unsafe-upload', {
        username: session.username,
        photoId,
        ipAddress: device.ipAddress,
        deviceType: device.deviceType,
        findings: outcome.findings,
      });
      return jsonResponse(422, {
        error: `Upload blocked: ${reasons.join('; ')}. The file was moved to quarantine and not used. ${
          access.allowed
            ? 'Uploading unsafe files again may lock you out of the website.'
            : 'Access from this device is now blocked.'
        }`,
        quarantined: true,
        blocked: !access.allowed,
      });
    });
  }
}

/** POST /api/session/finish - builds the PDF report, closes the session and logs the user out. */
export class FinishSessionRoute implements AuthenticatedRouteHandler {
  constructor(
    private readonly sessions: Pick<SessionService, 'finish'>,
    private readonly basePath?: string,
  ) {}

  handle(request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    return handleSessionErrors(async () =>
      withCookies(jsonResponse(200, await this.sessions.finish(session)), [
        expiredSessionCookie(cookiePath(request.stage, this.basePath)),
      ]),
    );
  }
}

/** POST /api/session/previous-report - PDF of the user's previous session (created if it was never finished). */
export class PreviousReportRoute implements AuthenticatedRouteHandler {
  constructor(private readonly sessions: Pick<SessionService, 'previousReport'>) {}

  handle(_request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    return handleSessionErrors(async () =>
      jsonResponse(200, await this.sessions.previousReport(session)),
    );
  }
}

/** POST /api/logout - ends the experiment and the sign-in on this device. */
export class LogoutRoute implements AuthenticatedRouteHandler {
  constructor(
    private readonly sessions: Pick<SessionService, 'signOut'>,
    private readonly log: SecurityLog,
    private readonly basePath?: string,
  ) {}

  async handle(request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    await this.sessions.signOut(session);
    this.log.event('signed-out', { username: session.username, ipAddress: request.sourceIp });
    return withCookies(jsonResponse(200, { signedOut: true }), [
      expiredSessionCookie(cookiePath(request.stage, this.basePath)),
    ]);
  }
}
