import type { Clock, IdGenerator } from '../platform/runtime';
import { isExpired, type SessionRecord, type SessionRepository } from '../sessions/types';
import type { PasswordHasher } from './password-hasher';
import {
  createSecret,
  formatToken,
  hashSecret,
  parseSessionCookie,
  secretMatches,
} from './session-token';
import { decryptSecret, isEncryptedSecret } from './secret-box';
import { verifyTotpCode } from './totp';
import { normalizeUsername, type UserRecord, type UserRepository } from './users';
import { parseRegisteredPasskey, verifyPasskeyAssertion, type PasskeyCredential } from './webauthn';

export interface AuthSettings {
  readonly sessionMinutes: number;
  readonly maxFailedAttempts: number;
  /** Upper bound for progressive backoff delays in seconds (replaces hard lockouts). */
  readonly maxDelaySeconds: number;
  /** Session record TTL in days for automatic DynamoDB cleanup. */
  readonly sessionRetentionDays?: number;
  /** Require TOTP (or passkey sign-in) for all password logins. */
  readonly requireMfa?: boolean;
  /** Master secret used to decrypt enc:v1: TOTP seeds stored in DynamoDB. */
  readonly totpEncryptionKey?: string;
  /** Optional static allow-list; when empty, users with enabled=true in UsersTable are allowed. */
  readonly allowedUsernames: ReadonlySet<string>;
}

export interface LoginContext {
  readonly timeZone: string;
  readonly userAgent: string;
  readonly trustedDevice?: boolean;
}

export type LoginResult =
  | {
      readonly outcome: 'success';
      readonly session: SessionRecord;
      readonly token: string;
      readonly knownUser: boolean;
    }
  | { readonly outcome: 'invalid'; readonly knownUser: boolean }
  | { readonly outcome: 'mfa-required'; readonly knownUser: boolean }
  | { readonly outcome: 'mfa-setup-required'; readonly knownUser: boolean }
  | {
      readonly outcome: 'locked';
      readonly retryAfterMinutes: number;
      readonly retryAfterSeconds: number;
      readonly knownUser: boolean;
    };

export interface SessionAuthenticator {
  authenticate(cookieHeader: string | undefined): Promise<SessionRecord | undefined>;
}

const MINUTE = 60_000;
const DAY_SECONDS = 86_400;

export const progressiveDelaySeconds = (
  attemptCount: number,
  maxFreeAttempts: number,
  maxDelaySeconds: number,
): number => {
  if (attemptCount <= maxFreeAttempts) {
    return 0;
  }
  const exponent = attemptCount - maxFreeAttempts - 1;
  return Math.min(maxDelaySeconds, 5 * 2 ** exponent);
};

export class AuthService implements SessionAuthenticator {
  private placeholderHash: Promise<string> | undefined;

  constructor(
    private readonly users: UserRepository,
    private readonly sessions: Pick<
      SessionRepository,
      'createSession' | 'findSession' | 'updateSession'
    >,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly settings: AuthSettings,
  ) {}

  async login(
    username: string,
    password: string,
    context: LoginContext,
    totpCode?: string,
  ): Promise<LoginResult> {
    const name = normalizeUsername(username);
    const now = this.clock.now();
    const user = await this.findAllowedUser(name, now);

    if (user === undefined) {
      // Spend the same hashing time as a real check so unknown usernames cannot be detected by timing.
      await this.hasher.verify(password, await this.placeholder());
      return { outcome: 'invalid', knownUser: false };
    }

    if (context.trustedDevice !== true) {
      const attempt = await this.users.beginLoginAttempt(
        user.username,
        now.toISOString(),
        this.settings.maxFailedAttempts,
        this.settings.maxDelaySeconds,
      );
      if (!attempt.allowed) {
        return {
          outcome: 'locked',
          retryAfterSeconds: attempt.retryAfterSeconds,
          retryAfterMinutes: Math.max(1, Math.ceil(attempt.retryAfterSeconds / 60)),
          knownUser: true,
        };
      }
    }

    if (!(await this.hasher.verify(password, user.passwordHash))) {
      return { outcome: 'invalid', knownUser: true };
    }

    let matchedTotpStep: number | undefined;
    if (user.totpSecret !== undefined) {
      if (totpCode === undefined || totpCode.trim() === '') {
        return { outcome: 'mfa-required', knownUser: true };
      }
      const totpKey = isEncryptedSecret(user.totpSecret)
        ? decryptSecret(user.totpSecret, this.settings.totpEncryptionKey ?? '')
        : user.totpSecret;
      const totp = verifyTotpCode(totpKey, totpCode, now.getTime(), user.lastTotpStep);
      if (!totp.valid) {
        return { outcome: 'invalid', knownUser: true };
      }
      matchedTotpStep = totp.matchedStep;
    } else if (this.settings.requireMfa === true) {
      return { outcome: 'mfa-setup-required', knownUser: true };
    }

    return this.issueSession(user, context, now, matchedTotpStep);
  }

  async passkeyLoginOptions(username?: string): Promise<{
    readonly allowCredentials: readonly { readonly id: string; readonly type: 'public-key' }[];
  }> {
    if (username === undefined || username.trim() === '') {
      return { allowCredentials: [] };
    }
    const user = await this.findAllowedUser(normalizeUsername(username), this.clock.now());
    return {
      allowCredentials: (user?.passkeys ?? []).map((item) => ({
        id: item.credentialId,
        type: 'public-key' as const,
      })),
    };
  }

  async loginWithPasskey(
    input: {
      readonly credentialId: string;
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly signature: string;
      readonly expectedChallenge: string;
      readonly expectedOrigin: string;
      readonly expectedRpId: string;
    },
    context: LoginContext,
  ): Promise<LoginResult> {
    const now = this.clock.now();
    const user = await this.users.findByCredentialId?.(input.credentialId);
    if (user === undefined || !this.isUserPermitted(user, now)) {
      return { outcome: 'invalid', knownUser: false };
    }
    const credential = user.passkeys?.find((item) => item.credentialId === input.credentialId);
    if (credential === undefined) {
      return { outcome: 'invalid', knownUser: false };
    }
    if (context.trustedDevice !== true) {
      const attempt = await this.users.beginLoginAttempt(
        user.username,
        now.toISOString(),
        this.settings.maxFailedAttempts,
        this.settings.maxDelaySeconds,
      );
      if (!attempt.allowed) {
        return {
          outcome: 'locked',
          retryAfterSeconds: attempt.retryAfterSeconds,
          retryAfterMinutes: Math.max(1, Math.ceil(attempt.retryAfterSeconds / 60)),
          knownUser: true,
        };
      }
    }
    let verification: { readonly valid: boolean; readonly nextCounter: number };
    try {
      verification = verifyPasskeyAssertion({
        credential,
        clientDataJSON: input.clientDataJSON,
        authenticatorData: input.authenticatorData,
        signature: input.signature,
        expectedChallenge: input.expectedChallenge,
        expectedOrigin: input.expectedOrigin,
        expectedRpId: input.expectedRpId,
      });
    } catch {
      return { outcome: 'invalid', knownUser: true };
    }
    if (!verification.valid) {
      return { outcome: 'invalid', knownUser: true };
    }
    await this.users.updatePasskeyCounter?.(
      user.username,
      credential.credentialId,
      verification.nextCounter,
    );
    return this.issueSession(user, context, now);
  }

  async registerPasskey(
    session: SessionRecord,
    input: {
      readonly clientDataJSON: string;
      readonly attestationObject?: string;
      readonly authenticatorData?: string;
      readonly expectedChallenge: string;
      readonly expectedOrigin: string;
      readonly expectedRpId: string;
      readonly label?: string;
    },
  ): Promise<PasskeyCredential> {
    const passkey = parseRegisteredPasskey({
      ...input,
      nowIso: this.clock.now().toISOString(),
    });
    if (this.users.addPasskey === undefined) {
      throw new Error('Passkey registration is not supported.');
    }
    await this.users.addPasskey(session.username, passkey);
    return passkey;
  }

  async authenticate(cookieHeader: string | undefined): Promise<SessionRecord | undefined> {
    const token = parseSessionCookie(cookieHeader);
    if (token === undefined) {
      return undefined;
    }

    const session = await this.sessions.findSession(token.sessionId);
    const now = this.clock.now();
    if (session?.status !== 'active' || isExpired(session, now)) {
      return undefined;
    }

    const user = await this.findAllowedUser(session.username, now);
    if (user === undefined) {
      return undefined;
    }
    if (
      user.passwordChangedAt !== undefined &&
      Date.parse(session.startedAt) < Date.parse(user.passwordChangedAt)
    ) {
      return undefined;
    }

    return secretMatches(token.secret, session.secretHash) ? session : undefined;
  }

  private async findAllowedUser(username: string, now: Date): Promise<UserRecord | undefined> {
    if (this.settings.allowedUsernames.size > 0 && !this.settings.allowedUsernames.has(username)) {
      return undefined;
    }
    const user = await this.users.find(username);
    if (user === undefined || !this.isUserPermitted(user, now)) {
      return undefined;
    }
    return user;
  }

  private isUserPermitted(user: UserRecord, now: Date): boolean {
    if (user.disabled === true) {
      return false;
    }
    if (
      this.settings.allowedUsernames.size > 0 &&
      !this.settings.allowedUsernames.has(user.username)
    ) {
      return false;
    }
    if (this.settings.allowedUsernames.size === 0 && user.enabled !== true) {
      return false;
    }
    if (user.expiresAt !== undefined && Date.parse(user.expiresAt) <= now.getTime()) {
      return false;
    }
    return true;
  }

  private async issueSession(
    user: UserRecord,
    context: LoginContext,
    now: Date,
    totpStep?: number,
  ): Promise<LoginResult> {
    if (user.lastSessionId !== undefined) {
      const previous = await this.sessions.findSession(user.lastSessionId);
      if (previous?.status === 'active') {
        await this.sessions.updateSession(previous.sessionId, {
          status: 'finished',
          finishedAt: now.toISOString(),
        });
      }
    }

    const secret = createSecret();
    const retentionDays = this.settings.sessionRetentionDays ?? 90;
    const session: SessionRecord = {
      sessionId: this.ids.uuid(),
      username: user.username,
      secretHash: hashSecret(secret),
      startedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.settings.sessionMinutes * MINUTE).toISOString(),
      status: 'active',
      timeZone: context.timeZone,
      userAgent: context.userAgent,
      ttl: Math.floor(now.getTime() / 1000) + retentionDays * DAY_SECONDS,
      ...(user.lastSessionId === undefined ? {} : { previousSessionId: user.lastSessionId }),
    };

    await this.sessions.createSession(session);
    await this.users.recordSuccessfulLogin(
      user.username,
      session.sessionId,
      now.toISOString(),
      totpStep,
    );

    return {
      outcome: 'success',
      session,
      token: formatToken({ sessionId: session.sessionId, secret }),
      knownUser: true,
    };
  }

  private placeholder(): Promise<string> {
    this.placeholderHash ??= this.hasher.hash('placeholder-password-for-timing');
    return this.placeholderHash;
  }
}
