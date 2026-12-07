import { progressiveDelaySeconds } from '../../../src/auth/auth-service';
import type { AttemptCheck, UserRecord, UserRepository } from '../../../src/auth/users';
import type { PasskeyCredential } from '../../../src/auth/webauthn';
import type { PasswordHasher } from '../../../src/auth/password-hasher';
import type { Clock, IdGenerator } from '../../../src/platform/runtime';
import type {
  DeviceDetails,
  DeviceRecord,
  DeviceRepository,
  StrikeKind,
} from '../../../src/security/device-access';
import type {
  PhotoChanges,
  PhotoRecord,
  SessionChanges,
  SessionRecord,
  SessionRepository,
} from '../../../src/sessions/types';
import type { ObjectStorage } from '../../../src/storage/object-storage';

export class TestClock implements Clock {
  constructor(private time = Date.parse('2026-11-02T10:00:00.000Z')) {}

  now(): Date {
    return new Date(this.time);
  }

  advanceMinutes(minutes: number): void {
    this.time += minutes * 60_000;
  }

  advanceSeconds(seconds: number): void {
    this.time += seconds * 1000;
  }
}

export const sequentialIds = (): IdGenerator => {
  let next = 1;
  return {
    uuid: () => {
      const id = `00000000-0000-4000-8000-${String(next).padStart(12, '0')}`;
      next += 1;
      return id;
    },
  };
};

/** Fast stand-in for scrypt: "hash:<password>". */
export const plainHasher: PasswordHasher = {
  hash: (password) => Promise.resolve(`hash:${password}`),
  verify: (password, encoded) => Promise.resolve(encoded === `hash:${password}`),
};

export class InMemoryUsers implements UserRepository {
  readonly users = new Map<string, UserRecord>();

  add(user: UserRecord): void {
    this.users.set(user.username, { enabled: true, ...user });
  }

  find(username: string): Promise<UserRecord | undefined> {
    return Promise.resolve(this.users.get(username));
  }

  findByCredentialId(credentialId: string): Promise<UserRecord | undefined> {
    return Promise.resolve(
      [...this.users.values()].find((user) =>
        user.passkeys?.some((key) => key.credentialId === credentialId),
      ),
    );
  }

  beginLoginAttempt(
    username: string,
    nowIso: string,
    maxFreeAttempts: number,
    maxDelaySeconds: number,
  ): Promise<AttemptCheck> {
    const user = this.users.get(username);
    if (user === undefined) {
      return Promise.reject(new Error(`No user ${username}`));
    }
    const nowMs = Date.parse(nowIso);
    const lockedMs = user.lockedUntil === undefined ? 0 : Date.parse(user.lockedUntil);
    if (lockedMs > nowMs) {
      return Promise.resolve({
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((lockedMs - nowMs) / 1000)),
        attemptCount: user.failedAttempts ?? 0,
      });
    }
    const hadExpiredDelay = user.lockedUntil !== undefined && lockedMs <= nowMs;
    const attemptCount = (user.failedAttempts ?? 0) + 1;
    const delay = progressiveDelaySeconds(attemptCount, maxFreeAttempts, maxDelaySeconds);
    const lockedUntil = delay > 0 ? new Date(nowMs + delay * 1000).toISOString() : undefined;
    this.users.set(username, {
      ...user,
      failedAttempts: attemptCount,
      ...(lockedUntil === undefined ? {} : { lockedUntil }),
    });
    if (attemptCount > maxFreeAttempts && !hadExpiredDelay) {
      return Promise.resolve({
        allowed: false,
        retryAfterSeconds: delay,
        attemptCount,
      });
    }
    return Promise.resolve({
      allowed: true,
      retryAfterSeconds: 0,
      attemptCount,
    });
  }

  lock(username: string, lockedUntil: string): Promise<void> {
    const user = this.users.get(username);
    if (user !== undefined) {
      this.users.set(username, { ...user, lockedUntil });
    }
    return Promise.resolve();
  }

  recordSuccessfulLogin(
    username: string,
    sessionId: string,
    _at: string,
    totpStep?: number,
  ): Promise<void> {
    const user = this.users.get(username);
    if (user !== undefined) {
      const { lockedUntil: _previous, ...rest } = user;
      this.users.set(username, {
        ...rest,
        failedAttempts: 0,
        lastSessionId: sessionId,
        ...(totpStep === undefined ? {} : { lastTotpStep: totpStep }),
      });
    }
    return Promise.resolve();
  }

  addPasskey(username: string, passkey: PasskeyCredential): Promise<void> {
    const user = this.users.get(username);
    if (user !== undefined) {
      this.users.set(username, { ...user, passkeys: [...(user.passkeys ?? []), passkey] });
    }
    return Promise.resolve();
  }

  updatePasskeyCounter(username: string, credentialId: string, counter: number): Promise<void> {
    const user = this.users.get(username);
    if (user?.passkeys !== undefined) {
      this.users.set(username, {
        ...user,
        passkeys: user.passkeys.map((item) =>
          item.credentialId === credentialId ? { ...item, counter } : item,
        ),
      });
    }
    return Promise.resolve();
  }
}

export class InMemorySessions implements SessionRepository {
  readonly sessions = new Map<string, SessionRecord>();
  readonly photos = new Map<string, PhotoRecord>();

  createSession(session: SessionRecord): Promise<void> {
    this.sessions.set(session.sessionId, session);
    return Promise.resolve();
  }

  findSession(sessionId: string): Promise<SessionRecord | undefined> {
    return Promise.resolve(this.sessions.get(sessionId));
  }

  updateSession(sessionId: string, changes: SessionChanges): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session !== undefined) {
      this.sessions.set(sessionId, { ...session, ...changes });
    }
    return Promise.resolve();
  }

  putPhoto(photo: PhotoRecord): Promise<void> {
    this.photos.set(photo.photoId, photo);
    return Promise.resolve();
  }

  updatePhoto(_sessionId: string, photoId: string, changes: PhotoChanges): Promise<void> {
    const photo = this.photos.get(photoId);
    if (photo !== undefined) {
      this.photos.set(photoId, { ...photo, ...changes });
    }
    return Promise.resolve();
  }

  listPhotos(sessionId: string): Promise<PhotoRecord[]> {
    return Promise.resolve(
      [...this.photos.values()].filter((photo) => photo.sessionId === sessionId),
    );
  }
}

export class InMemoryStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Uint8Array | string; contentType: string }>();

  createUploadUrl(
    key: string,
    contentType: string,
    _expiresInSeconds: number,
    contentLength?: number,
  ): Promise<string> {
    return Promise.resolve(
      `https://upload.test/${key}?type=${encodeURIComponent(contentType)}&length=${String(contentLength ?? 'any')}`,
    );
  }

  createDownloadUrl(key: string, fileName: string): Promise<string> {
    return Promise.resolve(`https://download.test/${key}?file=${encodeURIComponent(fileName)}`);
  }

  putObject(key: string, body: Uint8Array | string, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
    return Promise.resolve();
  }

  getObject(key: string): Promise<Uint8Array | undefined> {
    const body = this.objects.get(key)?.body;
    if (body === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve(typeof body === 'string' ? new TextEncoder().encode(body) : body);
  }

  headObject(key: string): Promise<{ size: number } | undefined> {
    const body = this.objects.get(key)?.body;
    if (body === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      size: typeof body === 'string' ? body.length : body.byteLength,
    });
  }

  moveObject(from: string, to: string): Promise<void> {
    const object = this.objects.get(from);
    if (object === undefined) {
      return Promise.reject(new Error(`No object ${from}`));
    }
    this.objects.set(to, object);
    this.objects.delete(from);
    return Promise.resolve();
  }

  deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
    return Promise.resolve();
  }
}

type StoredDevice = DeviceRecord & { details?: DeviceDetails; [key: string]: unknown };

/** Same rules as the DynamoDB repository: atomic strike counts and a conditional, counter-resetting block. */
export class InMemoryDevices implements DeviceRepository {
  readonly devices = new Map<string, StoredDevice>();

  set(record: StoredDevice): void {
    this.devices.set(record.deviceKey, record);
  }

  findMany(deviceKeys: readonly string[]): Promise<DeviceRecord[]> {
    return Promise.resolve(
      deviceKeys.flatMap((key) => {
        const found = this.devices.get(key);
        return found === undefined ? [] : [found];
      }),
    );
  }

  recordStrike(deviceKey: string, kind: StrikeKind, details: DeviceDetails): Promise<DeviceRecord> {
    const existing = this.devices.get(deviceKey) ?? {
      deviceKey,
      status: 'watch' as const,
    };
    const updated: StoredDevice = {
      ...existing,
      [kind]: (existing[kind] ?? 0) + 1,
      ...(details.ttl !== undefined && existing.ttl === undefined ? { ttl: details.ttl } : {}),
      details,
    };
    this.devices.set(deviceKey, updated);
    return Promise.resolve(updated);
  }

  block(
    deviceKey: string,
    kind: StrikeKind,
    minimum: number,
    until: string,
    details: DeviceDetails,
  ): Promise<DeviceRecord | undefined> {
    const existing = this.devices.get(deviceKey);
    if (
      existing === undefined ||
      existing.status === 'allowed' ||
      existing.status === 'blacklisted' ||
      (existing[kind] ?? 0) < minimum
    ) {
      return Promise.resolve(undefined);
    }
    const updated: StoredDevice = {
      ...existing,
      status: 'blocked',
      blockedUntil: until,
      blockCount: (existing.blockCount ?? 0) + 1,
      [kind]: 0,
      details,
    };
    this.devices.set(deviceKey, updated);
    return Promise.resolve(updated);
  }

  blacklist(deviceKey: string, details: DeviceDetails): Promise<void> {
    const {
      blockedUntil: _until,
      ttl: _ttl,
      ...existing
    } = this.devices.get(deviceKey) ?? {
      deviceKey,
    };
    this.devices.set(deviceKey, { ...existing, status: 'blacklisted', details });
    return Promise.resolve();
  }

  flagForReview(deviceKey: string, details: DeviceDetails): Promise<void> {
    const existing = this.devices.get(deviceKey) ?? { deviceKey };
    this.devices.set(deviceKey, { ...existing, pendingAdminReview: true, details });
    return Promise.resolve();
  }

  clearFailedAttempts(deviceKey: string): Promise<void> {
    const existing = this.devices.get(deviceKey);
    if (existing !== undefined) {
      this.devices.set(deviceKey, { ...existing, failedAttempts: 0 });
    }
    return Promise.resolve();
  }
}
