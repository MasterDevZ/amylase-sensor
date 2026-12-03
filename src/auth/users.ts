export interface UserRecord {
  readonly username: string;
  readonly passwordHash: string;
  readonly createdAt: string;
  readonly failedAttempts?: number;
  readonly lockedUntil?: string;
  readonly lastSessionId?: string;
}

export interface UserRepository {
  find(username: string): Promise<UserRecord | undefined>;
  /** Atomically adds one failed attempt and returns the new count, so parallel guesses all count. */
  recordFailedLogin(username: string): Promise<number>;
  lock(username: string, until: string): Promise<void>;
  recordSuccessfulLogin(username: string, sessionId: string, at: string): Promise<void>;
}

export const USERNAME_PATTERN = /^[a-z0-9._-]{3,32}$/;

export const normalizeUsername = (username: string): string => username.trim().toLowerCase();
