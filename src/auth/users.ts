import type { PasskeyCredential } from './webauthn';

export interface UserRecord {
  readonly username: string;
  readonly passwordHash: string;
  readonly createdAt: string;
  readonly enabled?: boolean;
  readonly disabled?: boolean;
  readonly expiresAt?: string;
  readonly ttl?: number;
  readonly passwordChangedAt?: string;
  readonly failedAttempts?: number;
  readonly lockedUntil?: string;
  readonly lastSessionId?: string;
  readonly totpSecret?: string;
  readonly lastTotpStep?: number;
  readonly passkeys?: readonly PasskeyCredential[];
}

export interface AttemptCheck {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
  readonly attemptCount: number;
}

export interface UserRepository {
  find(username: string): Promise<UserRecord | undefined>;
  findByCredentialId?(credentialId: string): Promise<UserRecord | undefined>;
  /**
   * Atomically checks any active delay/lock and increments the attempt counter BEFORE verifying
   * credentials, preventing parallel bursts from getting extra guesses.
   */
  beginLoginAttempt(
    username: string,
    nowIso: string,
    maxFreeAttempts: number,
    maxDelaySeconds: number,
  ): Promise<AttemptCheck>;
  lock(username: string, until: string): Promise<void>;
  recordSuccessfulLogin(
    username: string,
    sessionId: string,
    at: string,
    totpStep?: number,
  ): Promise<void>;
  addPasskey?(username: string, passkey: PasskeyCredential): Promise<void>;
  updatePasskeyCounter?(username: string, credentialId: string, counter: number): Promise<void>;
}

export const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;

export const normalizeUsername = (username: string): string => username.trim().toLowerCase();
