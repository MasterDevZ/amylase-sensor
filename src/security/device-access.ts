import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseCookies } from '../auth/session-token';
import type { HttpRequest } from '../http/types';
import type { Clock } from '../platform/runtime';
import { consoleSecurityLog, type SecurityLog } from './security-log';

/** Host-only, long-lived signed device identifier. */
export const DEVICE_COOKIE = '__Host-amylase_device';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const SIGNED_COOKIE_PATTERN = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;
export const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const DEVICE_RETENTION_DAYS = 90;

const MINUTE = 60_000;
const DAY_SECONDS = 86_400;

/** 'allowed' is an administrator override: the device is never blocked by these rules. */
export type DeviceStatus = 'watch' | 'blocked' | 'blacklisted' | 'allowed';

export type StrikeKind = 'failedAttempts' | 'maliciousUploads';

export interface DeviceRecord {
  readonly deviceKey: string;
  readonly status?: DeviceStatus;
  readonly failedAttempts?: number;
  readonly maliciousUploads?: number;
  readonly blockCount?: number;
  readonly blockedUntil?: string;
  readonly pendingAdminReview?: boolean;
  readonly ttl?: number;
}

/** Who and where, stored on the device record for administrators. */
export interface DeviceDetails {
  readonly ipAddress: string;
  readonly deviceType: string;
  readonly userAgent: string;
  readonly location: string;
  readonly username?: string;
  readonly reason: string;
  readonly at: string;
  readonly ttl?: number;
}

export interface DeviceRepository {
  findMany(deviceKeys: readonly string[]): Promise<DeviceRecord[]>;
  /** Atomically adds one strike of kind and stores the details; returns the updated record. */
  recordStrike(deviceKey: string, kind: StrikeKind, details: DeviceDetails): Promise<DeviceRecord>;
  /**
   * Blocks the device until 'until' and adds one to its block count, but only while it still has at
   * least 'minimum' strikes, so parallel requests block it once. Returns undefined if another request won.
   */
  block(
    deviceKey: string,
    kind: StrikeKind,
    minimum: number,
    until: string,
    details: DeviceDetails,
  ): Promise<DeviceRecord | undefined>;
  blacklist(deviceKey: string, details: DeviceDetails): Promise<void>;
  flagForReview?(deviceKey: string, details: DeviceDetails): Promise<void>;
  clearFailedAttempts(deviceKey: string, at: string): Promise<void>;
}

export interface DeviceIdentity {
  /** Primary key: the signed device cookie, or the normalized IP key when the client has none. */
  readonly key: string;
  /** Normalized IP key (exact IPv4 or IPv6 /64 prefix). */
  readonly ipKey: string;
  /** Every key checked for blocks: the device and its IP key. */
  readonly keys: readonly string[];
  /** Signed cookie value to set when the client had no valid device cookie. */
  readonly newDeviceCookie?: string;
  readonly ipAddress: string;
  readonly deviceType: string;
  readonly userAgent: string;
  readonly location: string;
}

export type AccessDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly permanent: boolean; readonly retryAfterMinutes: number };

export interface DeviceRules {
  /** A device is blocked once it has more failed sign-ins than this. */
  readonly maxFailedAttempts: number;
  /** A device is blocked when it reaches this many unsafe uploads. */
  readonly maxUnsafeUploads: number;
  readonly blockMinutes: number;
  /** A cookie-identified device is blacklisted permanently when blocked this many times; IPs require admin review. */
  readonly blacklistAfterBlocks: number;
}

export const DEFAULT_DEVICE_RULES: DeviceRules = {
  maxFailedAttempts: 5,
  maxUnsafeUploads: 3,
  blockMinutes: 10,
  blacklistAfterBlocks: 3,
};

const ALLOWED: AccessDecision = { allowed: true };

const signId = (deviceId: string, secret: string): string =>
  createHmac('sha256', secret).update(deviceId).digest('base64url');

export const signDeviceId = (deviceId: string, secret: string): string => {
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error('Invalid device ID format');
  }
  return `${deviceId}.${signId(deviceId, secret)}`;
};

export const verifyDeviceCookie = (
  value: string | undefined,
  secret: string,
): string | undefined => {
  if (value === undefined || secret === '') {
    return undefined;
  }
  const match = SIGNED_COOKIE_PATTERN.exec(value);
  if (match === null) {
    return undefined;
  }
  const deviceId = match[1];
  const signature = match[2];
  if (deviceId === undefined || signature === undefined) {
    return undefined;
  }
  const expected = Buffer.from(signId(deviceId, secret));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected)
    ? deviceId
    : undefined;
};

const expandIpv6 = (raw: string): string[] | undefined => {
  const withoutZone = raw.split('%')[0] ?? raw;
  const halves = withoutZone.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const left = (halves[0] ?? '').split(':').filter((part) => part !== '');
  const right = (halves[1] ?? '').split(':').filter((part) => part !== '');
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) {
    return undefined;
  }
  if (halves.length === 2 && missing < 1) {
    return undefined;
  }
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-fA-F]{1,4}$/.test(group))) {
    return undefined;
  }
  return groups.map((group) => group.toLowerCase().padStart(4, '0'));
};

/** Normalizes IPv4 addresses directly and groups IPv6 addresses into their /64 prefix. */
export const normalizeIpKey = (ipAddress: string): string => {
  const trimmed = ipAddress.trim();
  if (trimmed === '' || trimmed === 'unknown') {
    return 'ip#unknown';
  }
  const v4Mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  if (v4Mapped?.[1] !== undefined) {
    return `ip#${v4Mapped[1]}`;
  }
  if (trimmed.includes(':')) {
    const groups = expandIpv6(trimmed);
    if (groups !== undefined) {
      return `ip#${groups.slice(0, 4).join(':')}::/64`;
    }
  }
  return `ip#${trimmed}`;
};

export const deviceCookie = (cookieValue: string): string =>
  `${DEVICE_COOKIE}=${cookieValue}; Path=/; Max-Age=${String(DEVICE_COOKIE_SECONDS)}; HttpOnly; Secure; SameSite=Lax`;

const DEVICES: readonly (readonly [RegExp, string])[] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android.*Mobile/, 'Android phone'],
  [/Android/, 'Android tablet'],
  [/CrOS/, 'Chromebook'],
  [/Macintosh/, 'Mac'],
  [/Windows/, 'Windows PC'],
  [/Linux/, 'Linux PC'],
];

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/EdgiOS|Edg\//, 'Edge'],
  [/CriOS|Chrome\//, 'Chrome'],
  [/FxiOS|Firefox\//, 'Firefox'],
  [/Safari\//, 'Safari'],
  [/curl|python|Go-http|node|axios|okhttp|java/i, 'Script'],
];

const firstMatch = (
  table: readonly (readonly [RegExp, string])[],
  value: string,
  fallback: string,
): string => table.find(([pattern]) => pattern.test(value))?.[1] ?? fallback;

/** A readable device description from the user agent, e.g. "iPhone - Safari". */
export const deviceTypeOf = (userAgent: string): string =>
  `${firstMatch(DEVICES, userAgent, 'Unknown device')} - ${firstMatch(BROWSERS, userAgent, 'Unknown browser')}`;

const describeBlock = (permanent: boolean, minutes: number): string =>
  permanent
    ? 'This device is blocked from the Amylase sensor website. Ask the administrator to restore access.'
    : `This device is blocked for ${String(minutes)} more minute${minutes === 1 ? '' : 's'} after repeated failed sign-ins or unsafe uploads.`;

export const blockMessage = (decision: AccessDecision): string =>
  decision.allowed ? '' : describeBlock(decision.permanent, decision.retryAfterMinutes);

/** Identifies devices with HMAC-signed cookies, refuses blocked ones, and tracks strikes on both device and IP. */
export class DeviceAccessService {
  constructor(
    private readonly devices: DeviceRepository,
    private readonly clock: Clock,
    private readonly secret: string,
    private readonly log: SecurityLog = consoleSecurityLog,
    private readonly rules: DeviceRules = DEFAULT_DEVICE_RULES,
  ) {
    if (secret === '') {
      throw new Error('DeviceAccessService requires a non-empty HMAC secret.');
    }
  }

  identify(request: HttpRequest): DeviceIdentity {
    const rawCookie = parseCookies(request.headers.cookie).get(DEVICE_COOKIE);
    const deviceId = verifyDeviceCookie(rawCookie, this.secret);
    const ipAddress = request.sourceIp === '' ? 'unknown' : request.sourceIp;
    const ipKey = normalizeIpKey(ipAddress);
    const userAgent = (request.headers['user-agent'] ?? 'unknown').slice(0, 300);
    const country = (request.headers['cloudfront-viewer-country'] ?? '').toUpperCase();

    return {
      key: deviceId === undefined ? ipKey : `device#${deviceId}`,
      ipKey,
      keys: deviceId === undefined ? [ipKey] : [`device#${deviceId}`, ipKey],
      ...(deviceId === undefined
        ? { newDeviceCookie: signDeviceId(randomBytes(16).toString('base64url'), this.secret) }
        : {}),
      ipAddress,
      deviceType: deviceTypeOf(userAgent),
      userAgent,
      location: COUNTRY_PATTERN.test(country) ? country : 'unknown',
    };
  }

  async isTrusted(identity: DeviceIdentity): Promise<boolean> {
    if (!identity.key.startsWith('device#')) {
      return false;
    }
    const records = await this.devices.findMany([identity.key]);
    return records.some(
      (record) => record.deviceKey === identity.key && record.status === 'allowed',
    );
  }

  async check(identity: DeviceIdentity): Promise<AccessDecision> {
    const records = await this.devices.findMany(identity.keys);
    if (
      records.some((record) => record.deviceKey === identity.key && record.status === 'allowed')
    ) {
      return ALLOWED;
    }

    if (records.some((record) => record.status === 'blacklisted')) {
      return { allowed: false, permanent: true, retryAfterMinutes: 0 };
    }

    const now = this.clock.now().getTime();
    const until = Math.max(
      0,
      ...records
        .filter((record) => record.status === 'blocked' && record.blockedUntil !== undefined)
        .map((record) => Date.parse(record.blockedUntil ?? '')),
    );

    return until > now
      ? { allowed: false, permanent: false, retryAfterMinutes: Math.ceil((until - now) / MINUTE) }
      : ALLOWED;
  }

  recordFailedLogin(identity: DeviceIdentity, username?: string): Promise<AccessDecision> {
    return this.strike(identity, 'failedAttempts', this.rules.maxFailedAttempts + 1, {
      ...(username === undefined ? {} : { username }),
      reason: 'failed sign-in',
    });
  }

  recordUnsafeUpload(
    identity: DeviceIdentity,
    username: string,
    reason: string,
  ): Promise<AccessDecision> {
    return this.strike(identity, 'maliciousUploads', this.rules.maxUnsafeUploads, {
      username,
      reason: `unsafe upload: ${reason}`,
    });
  }

  async recordSuccessfulLogin(identity: DeviceIdentity): Promise<void> {
    const nowIso = this.clock.now().toISOString();
    await this.devices.clearFailedAttempts(identity.key, nowIso);
    if (identity.key !== identity.ipKey) {
      await this.devices.clearFailedAttempts(identity.ipKey, nowIso);
    }
  }

  private async strike(
    identity: DeviceIdentity,
    kind: StrikeKind,
    threshold: number,
    event: { readonly username?: string; readonly reason: string },
  ): Promise<AccessDecision> {
    const now = this.clock.now();
    const details: DeviceDetails = {
      ipAddress: identity.ipAddress,
      deviceType: identity.deviceType,
      userAgent: identity.userAgent,
      location: identity.location,
      ...(event.username === undefined ? {} : { username: event.username.slice(0, 64) }),
      reason: event.reason,
      at: now.toISOString(),
      ttl: Math.floor(now.getTime() / 1000) + DEVICE_RETENTION_DAYS * DAY_SECONDS,
    };

    const primaryDecision = await this.applyStrike(identity.key, kind, threshold, details, now);
    if (identity.key === identity.ipKey) {
      return primaryDecision;
    }

    // Trusted ('allowed') devices do not penalize a shared IP address.
    const primaryRecords = await this.devices.findMany([identity.key]);
    if (primaryRecords.some((record) => record.status === 'allowed')) {
      return ALLOWED;
    }

    const ipDecision = await this.applyStrike(identity.ipKey, kind, threshold, details, now);
    if (!primaryDecision.allowed) {
      return primaryDecision;
    }
    return ipDecision;
  }

  private async applyStrike(
    deviceKey: string,
    kind: StrikeKind,
    threshold: number,
    details: DeviceDetails,
    now: Date,
  ): Promise<AccessDecision> {
    const record = await this.devices.recordStrike(deviceKey, kind, details);
    if (record.status === 'allowed' || (record[kind] ?? 0) < threshold) {
      return ALLOWED;
    }

    const until = new Date(now.getTime() + this.rules.blockMinutes * MINUTE).toISOString();
    const blocked = await this.devices.block(deviceKey, kind, threshold, until, details);
    const logged = { deviceKey, ...details };

    if ((blocked?.blockCount ?? 0) >= this.rules.blacklistAfterBlocks) {
      if (deviceKey.startsWith('ip#')) {
        // IPs (shared lab Wi-Fi / carrier NAT) require admin review before permanent ban.
        await this.devices.flagForReview?.(deviceKey, details);
        this.log.event('ip-review-required', { ...logged, blockCount: blocked?.blockCount, until });
        return { allowed: false, permanent: false, retryAfterMinutes: this.rules.blockMinutes };
      }
      await this.devices.blacklist(deviceKey, details);
      this.log.event('device-blacklisted', logged);
      return { allowed: false, permanent: true, retryAfterMinutes: 0 };
    }

    if (blocked !== undefined) {
      this.log.event('device-blocked', { ...logged, blockCount: blocked.blockCount, until });
    }

    return { allowed: false, permanent: false, retryAfterMinutes: this.rules.blockMinutes };
  }
}
