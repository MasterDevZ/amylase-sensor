import type { Clock, IdGenerator } from '../platform/runtime';
import { isExpired, type SessionRecord, type SessionStore } from '../sessions/types';
import type { PasswordHasher } from './password-hasher';
import {
  createSecret,
  formatToken,
  hashSecret,
  parseCookies,
  parseToken,
  secretMatches,
  SESSION_COOKIE,
} from './session-token';
import { normalizeUsername, type UserRepository } from './users';

export interface AuthSettings {
  readonly sessionMinutes: number;
  readonly maxFailedAttempts: number;
  readonly lockMinutes: number;
  /** Everyone else is refused, even with a correct password or an existing session. */
  readonly allowedUsernames: ReadonlySet<string>;
}

export interface LoginContext {
  readonly timeZone: string;
  readonly userAgent: string;
}

export type LoginResult =
  | { readonly outcome: 'success'; readonly session: SessionRecord; readonly token: string }
  | { readonly outcome: 'invalid' }
  | { readonly outcome: 'locked'; readonly retryAfterMinutes: number };

export interface SessionAuthenticator {
  authenticate(cookieHeader: string | undefined): Promise<SessionRecord | undefined>;
}

const MINUTE = 60_000;

export class AuthService implements SessionAuthenticator {
  private placeholderHash: Promise<string> | undefined;

  constructor(
    private readonly users: UserRepository,
    private readonly sessions: SessionStore,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly settings: AuthSettings,
  ) {}

  async login(username: string, password: string, context: LoginContext): Promise<LoginResult> {
    const name = normalizeUsername(username);
    const user = this.settings.allowedUsernames.has(name) ? await this.users.find(name) : undefined;
    const now = this.clock.now();

    if (user === undefined) {
      // Spend the same hashing time as a real check so unknown usernames cannot be detected by timing.
      await this.hasher.verify(password, await this.placeholder());
      return { outcome: 'invalid' };
    }

    const lockedUntil = user.lockedUntil === undefined ? 0 : Date.parse(user.lockedUntil);
    if (lockedUntil > now.getTime()) {
      return {
        outcome: 'locked',
        retryAfterMinutes: Math.ceil((lockedUntil - now.getTime()) / MINUTE),
      };
    }

    if (!(await this.hasher.verify(password, user.passwordHash))) {
      return this.recordFailure(user.username, now);
    }

    const secret = createSecret();
    const session: SessionRecord = {
      sessionId: this.ids.uuid(),
      username: user.username,
      secretHash: hashSecret(secret),
      startedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.settings.sessionMinutes * MINUTE).toISOString(),
      status: 'active',
      timeZone: context.timeZone,
      userAgent: context.userAgent,
      ...(user.lastSessionId === undefined ? {} : { previousSessionId: user.lastSessionId }),
    };

    await this.sessions.createSession(session);
    await this.users.recordSuccessfulLogin(user.username, session.sessionId, now.toISOString());

    return {
      outcome: 'success',
      session,
      token: formatToken({ sessionId: session.sessionId, secret }),
    };
  }

  async authenticate(cookieHeader: string | undefined): Promise<SessionRecord | undefined> {
    const token = parseToken(parseCookies(cookieHeader).get(SESSION_COOKIE));
    if (token === undefined) {
      return undefined;
    }

    const session = await this.sessions.findSession(token.sessionId);
    if (
      session?.status !== 'active' ||
      isExpired(session, this.clock.now()) ||
      !this.settings.allowedUsernames.has(session.username)
    ) {
      return undefined;
    }

    return secretMatches(token.secret, session.secretHash) ? session : undefined;
  }

  private async recordFailure(username: string, now: Date): Promise<LoginResult> {
    const failures = await this.users.recordFailedLogin(username);
    if (failures < this.settings.maxFailedAttempts) {
      return { outcome: 'invalid' };
    }
    const until = new Date(now.getTime() + this.settings.lockMinutes * MINUTE).toISOString();
    await this.users.lock(username, until);
    return { outcome: 'locked', retryAfterMinutes: this.settings.lockMinutes };
  }

  private placeholder(): Promise<string> {
    this.placeholderHash ??= this.hasher.hash('placeholder-password-for-timing');
    return this.placeholderHash;
  }
}
