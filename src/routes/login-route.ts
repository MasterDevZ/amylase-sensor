import type { AuthService } from '../auth/auth-service';
import { sessionCookie } from '../auth/session-token';
import { normalizeUsername } from '../auth/users';
import { createWebAuthnChallenge, verifyWebAuthnChallenge } from '../auth/webauthn';
import { parseBody, resolvePublicHost } from '../http/request-guards';
import { errorResponse, jsonResponse, redirectResponse, withCookies } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import type { Clock } from '../platform/runtime';
import { blockMessage, type DeviceAccessService } from '../security/device-access';
import type { SecurityLog } from '../security/security-log';
import type { SessionRecord } from '../sessions/types';
import { cookiePath, type AuthenticatedRouteHandler } from './authenticated';
import {
  loginSchema,
  passkeyLoginVerifySchema,
  passkeyOptionsSchema,
  passkeyRegisterOptionsSchema,
  passkeyRegisterVerifySchema,
} from './request-schemas';

export interface RouteOriginOptions {
  readonly basePath?: string;
  readonly publicOrigin?: string;
  readonly originVerifySecret?: string;
}

const MISSING_HOST_MESSAGE =
  'We could not verify this website address. Please refresh the page and try again.';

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

const requestHostAndOrigin = (
  request: HttpRequest,
  options: RouteOriginOptions = {},
): { readonly rpId: string; readonly origin: string } | undefined => {
  if (options.publicOrigin !== undefined) {
    return { rpId: new URL(options.publicOrigin).hostname, origin: options.publicOrigin };
  }
  const host = resolvePublicHost(request, options.originVerifySecret);
  if (host === undefined || host === '') {
    return undefined;
  }
  const rpId = host.split(':')[0] ?? host;
  return { rpId, origin: `https://${host}` };
};

/** POST /api/login - checks credentials (and TOTP if enabled) and starts a new experiment. */
export class LoginRoute implements RouteHandler {
  constructor(
    private readonly auth: Pick<AuthService, 'login'>,
    private readonly devices: Pick<
      DeviceAccessService,
      'identify' | 'isTrusted' | 'recordFailedLogin' | 'recordSuccessfulLogin'
    >,
    private readonly log: SecurityLog,
    private readonly basePath?: string,
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const body = parseBody(request, loginSchema);
    if (!body.ok) {
      return body.response;
    }

    const device = this.devices.identify(request);
    const trustedDevice = await this.devices.isTrusted(device);
    const normalized = normalizeUsername(body.value.username).slice(0, 64);
    const result = await this.auth.login(
      body.value.username,
      body.value.password,
      {
        timeZone: validTimeZone(body.value.timeZone),
        userAgent: (request.headers['user-agent'] ?? 'unknown').slice(0, 300),
        trustedDevice,
      },
      body.value.totpCode,
    );

    // Never log or persist an unknown typed username (users sometimes type their password there).
    const safeUsername = result.knownUser ? normalized : undefined;
    const where = {
      ...(safeUsername === undefined ? {} : { username: safeUsername }),
      ipAddress: device.ipAddress,
      deviceType: device.deviceType,
      location: device.location,
    };

    if (result.outcome === 'mfa-required') {
      this.log.event('mfa-required', where);
      return jsonResponse(401, {
        error: 'Please enter the 6-digit code from your authenticator app to finish signing in.',
        mfaRequired: true,
      });
    }

    if (result.outcome === 'mfa-setup-required') {
      this.log.event('mfa-required', where);
      return errorResponse(
        403,
        'Two-factor sign-in is required for this account. Use a passkey or ask your lab administrator to finish setting up your authenticator app.',
      );
    }

    if (result.outcome !== 'success') {
      const access = await this.devices.recordFailedLogin(device, safeUsername);
      this.log.event(result.outcome === 'locked' ? 'account-locked' : 'login-failed', where);
      if (!access.allowed) {
        return jsonResponse(403, { error: blockMessage(access), blocked: true });
      }
      if (result.outcome === 'locked') {
        const waitText =
          result.retryAfterSeconds < 60
            ? `${String(result.retryAfterSeconds)} seconds`
            : `${String(result.retryAfterMinutes)} minute${result.retryAfterMinutes === 1 ? '' : 's'}`;
        return errorResponse(
          429,
          `Too many incorrect attempts. Please wait ${waitText} before trying again.`,
        );
      }
      return errorResponse(
        401,
        'Incorrect username, password, or 6-digit code. Please check your details and try again.',
      );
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
      [sessionCookie(result.token, cookiePath(request.stage, this.basePath), maxAge)],
    );
  }
}

/** POST /api/login/passkey/options - issues a signed WebAuthn challenge for passkey sign-in. */
export class PasskeyLoginOptionsRoute implements RouteHandler {
  constructor(
    private readonly auth: Pick<AuthService, 'passkeyLoginOptions'>,
    private readonly clock: Clock,
    private readonly secret: string,
    private readonly options: RouteOriginOptions = {},
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const body = parseBody(request, passkeyOptionsSchema);
    if (!body.ok) {
      return body.response;
    }
    const origin = requestHostAndOrigin(request, this.options);
    if (origin === undefined) {
      return errorResponse(400, MISSING_HOST_MESSAGE);
    }
    const { allowCredentials } = await this.auth.passkeyLoginOptions(body.value.username);
    const { challenge, token } = createWebAuthnChallenge(
      { rpId: origin.rpId, origin: origin.origin, kind: 'login' },
      this.secret,
      this.clock.now().getTime(),
    );
    return jsonResponse(200, {
      challenge,
      challengeToken: token,
      rpId: origin.rpId,
      allowCredentials,
      userVerification: 'preferred',
      timeout: 60_000,
    });
  }
}

/** POST /api/login/passkey/verify - verifies a WebAuthn passkey assertion and starts a session. */
export class PasskeyLoginVerifyRoute implements RouteHandler {
  constructor(
    private readonly auth: Pick<AuthService, 'loginWithPasskey'>,
    private readonly devices: Pick<
      DeviceAccessService,
      'identify' | 'isTrusted' | 'recordFailedLogin' | 'recordSuccessfulLogin'
    >,
    private readonly clock: Clock,
    private readonly secret: string,
    private readonly log: SecurityLog,
    private readonly options: RouteOriginOptions = {},
  ) {}

  async handle(request: HttpRequest): Promise<HttpResponse> {
    const body = parseBody(request, passkeyLoginVerifySchema);
    if (!body.ok) {
      return body.response;
    }
    const origin = requestHostAndOrigin(request, this.options);
    if (origin === undefined) {
      return errorResponse(400, MISSING_HOST_MESSAGE);
    }
    const challenge = verifyWebAuthnChallenge(
      body.value.challengeToken,
      'login',
      origin.rpId,
      origin.origin,
      this.secret,
      this.clock.now().getTime(),
    );
    if (challenge === undefined) {
      return errorResponse(
        401,
        'Your passkey prompt timed out. Please try signing in with your passkey again.',
      );
    }

    const device = this.devices.identify(request);
    const trustedDevice = await this.devices.isTrusted(device);
    const result = await this.auth.loginWithPasskey(
      {
        credentialId: body.value.credentialId,
        clientDataJSON: body.value.clientDataJSON,
        authenticatorData: body.value.authenticatorData,
        signature: body.value.signature,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin.origin,
        expectedRpId: origin.rpId,
      },
      {
        timeZone: validTimeZone(body.value.timeZone),
        userAgent: (request.headers['user-agent'] ?? 'unknown').slice(0, 300),
        trustedDevice,
      },
    );

    if (result.outcome !== 'success') {
      const access = await this.devices.recordFailedLogin(device);
      this.log.event('login-failed', {
        ipAddress: device.ipAddress,
        deviceType: device.deviceType,
        location: device.location,
      });
      if (!access.allowed) {
        return jsonResponse(403, { error: blockMessage(access), blocked: true });
      }
      return errorResponse(
        401,
        'We could not verify that passkey. Please try again, or sign in with your username and password.',
      );
    }

    await this.devices.recordSuccessfulLogin(device);
    this.log.event('login-succeeded', {
      username: result.session.username,
      ipAddress: device.ipAddress,
      deviceType: device.deviceType,
      location: device.location,
    });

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
      [sessionCookie(result.token, cookiePath(request.stage, this.options.basePath), maxAge)],
    );
  }
}

/** POST /api/auth/passkey/register/options - issues a registration challenge for the signed-in user. */
export class PasskeyRegisterOptionsRoute implements AuthenticatedRouteHandler {
  constructor(
    private readonly clock: Clock,
    private readonly secret: string,
    private readonly options: RouteOriginOptions = {},
  ) {}

  handle(request: HttpRequest, session: SessionRecord): HttpResponse {
    const body = parseBody(request, passkeyRegisterOptionsSchema);
    if (!body.ok) {
      return body.response;
    }
    const origin = requestHostAndOrigin(request, this.options);
    if (origin === undefined) {
      return errorResponse(400, MISSING_HOST_MESSAGE);
    }
    const { challenge, token } = createWebAuthnChallenge(
      {
        rpId: origin.rpId,
        origin: origin.origin,
        kind: 'register',
        username: session.username,
      },
      this.secret,
      this.clock.now().getTime(),
    );
    return jsonResponse(200, {
      challenge,
      challengeToken: token,
      rp: { name: 'Amylase Sensor', id: origin.rpId },
      user: {
        id: Buffer.from(session.username, 'utf8').toString('base64url'),
        name: session.username,
        displayName: session.username,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'required',
        requireResidentKey: true,
        userVerification: 'preferred',
      },
      attestation: 'none',
      timeout: 60_000,
    });
  }
}

/** POST /api/auth/passkey/register/verify - saves a newly registered passkey for the signed-in user. */
export class PasskeyRegisterVerifyRoute implements AuthenticatedRouteHandler {
  constructor(
    private readonly auth: Pick<AuthService, 'registerPasskey'>,
    private readonly clock: Clock,
    private readonly secret: string,
    private readonly options: RouteOriginOptions = {},
  ) {}

  async handle(request: HttpRequest, session: SessionRecord): Promise<HttpResponse> {
    const body = parseBody(request, passkeyRegisterVerifySchema);
    if (!body.ok) {
      return body.response;
    }
    const origin = requestHostAndOrigin(request, this.options);
    if (origin === undefined) {
      return errorResponse(400, MISSING_HOST_MESSAGE);
    }
    const challenge = verifyWebAuthnChallenge(
      body.value.challengeToken,
      'register',
      origin.rpId,
      origin.origin,
      this.secret,
      this.clock.now().getTime(),
    );
    if (challenge?.username !== session.username) {
      return errorResponse(
        400,
        'That passkey setup timed out. Please try adding your passkey again.',
      );
    }
    try {
      const passkey = await this.auth.registerPasskey(session, {
        clientDataJSON: body.value.clientDataJSON,
        attestationObject: body.value.attestationObject,
        authenticatorData: body.value.authenticatorData,
        expectedChallenge: challenge.challenge,
        expectedOrigin: origin.origin,
        expectedRpId: origin.rpId,
        label: body.value.label,
      });
      return jsonResponse(201, {
        credentialId: passkey.credentialId,
        createdAt: passkey.createdAt,
      });
    } catch {
      return errorResponse(400, 'We could not save that passkey on this device. Please try again.');
    }
  }
}

/** GET /.well-known/apple-appsite-association - associates Apple Passwords / native iOS or macOS apps if configured. */
export class AppleAppSiteAssociationRoute implements RouteHandler {
  constructor(private readonly apps: readonly string[] = []) {}

  handle(): HttpResponse {
    return jsonResponse(200, { webcredentials: { apps: this.apps } });
  }
}

/** GET /.well-known/change-password - standard discovery redirect for password managers like Apple Passwords. */
export class ChangePasswordRoute implements RouteHandler {
  constructor(private readonly basePath?: string) {}

  handle(request: HttpRequest): HttpResponse {
    const stage =
      /^[A-Za-z0-9_-]*$/.test(request.stage) && request.stage !== '' ? `/${request.stage}/` : '/';
    return redirectResponse(this.basePath ?? stage);
  }
}
