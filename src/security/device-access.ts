import { randomBytes } from 'node:crypto';
import { parseCookies } from '../auth/session-token';
import type { HttpRequest } from '../http/types';
import type { Clock } from '../platform/runtime';
import { consoleSecurityLog, type SecurityLog } from './security-log';

/** Host-only, long-lived device identifier. Websites cannot read MAC addresses, so this stands in for one. */
export const DEVICE_COOKIE = '__Host-amylase_device';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;

const MINUTE = 60_000;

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
  clearFailedAttempts(deviceKey: string, at: string): Promise<void>;
}

export interface DeviceIdentity {
  /** Record key for strikes: the device cookie, or the IP address when the client sends none. */
  readonly key: string;
  /** Every key checked for blocks: the device and its IP address. */
  readonly keys: readonly string[];
  /** Set when the client had no valid device cookie; send it back as a new cookie. */
  readonly newDeviceId?: string;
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
  /** A device is blacklisted permanently when it is blocked this many times. */
  readonly blacklistAfterBlocks: number;
}

export const DEFAULT_DEVICE_RULES: DeviceRules = {
  maxFailedAttempts: 5,
  maxUnsafeUploads: 3,
  blockMinutes: 10,
  blacklistAfterBlocks: 3,
};

const ALLOWED: AccessDecision = { allowed: true };

export const deviceCookie = (deviceId: string): string =>
  `${DEVICE_COOKIE}=${deviceId}; Path=/; Max-Age=${String(DEVICE_COOKIE_SECONDS)}; HttpOnly; Secure; SameSite=Lax`;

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

/** Identifies devices, refuses blocked ones, and blocks or blacklists devices that keep failing. */
export class DeviceAccessService {
  constructor(
    private readonly devices: DeviceRepository,
    private readonly clock: Clock,
    private readonly log: SecurityLog = consoleSecurityLog,
    private readonly rules: DeviceRules = DEFAULT_DEVICE_RULES,
  ) {}

  identify(request: HttpRequest): DeviceIdentity {
    const cookie = parseCookies(request.headers.cookie).get(DEVICE_COOKIE);
    const deviceId = cookie !== undefined && DEVICE_ID_PATTERN.test(cookie) ? cookie : undefined;
    const ipAddress = request.sourceIp === '' ? 'unknown' : request.sourceIp;
    const ipKey = `ip#${ipAddress}`;
    const userAgent = (request.headers['user-agent'] ?? 'unknown').slice(0, 300);
    const country = (request.headers['cloudfront-viewer-country'] ?? '').toUpperCase();

    return {
      key: deviceId === undefined ? ipKey : `device#${deviceId}`,
      keys: deviceId === undefined ? [ipKey] : [`device#${deviceId}`, ipKey],
      ...(deviceId === undefined ? { newDeviceId: randomBytes(16).toString('base64url') } : {}),
      ipAddress,
      deviceType: deviceTypeOf(userAgent),
      userAgent,
      location: COUNTRY_PATTERN.test(country) ? country : 'unknown',
    };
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

  recordFailedLogin(identity: DeviceIdentity, username: string): Promise<AccessDecision> {
    return this.strike(identity, 'failedAttempts', this.rules.maxFailedAttempts + 1, {
      username,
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
    await this.devices.clearFailedAttempts(identity.key, this.clock.now().toISOString());
  }

  private async strike(
    identity: DeviceIdentity,
    kind: StrikeKind,
    threshold: number,
    event: { readonly username: string; readonly reason: string },
  ): Promise<AccessDecision> {
    const details: DeviceDetails = {
      ipAddress: identity.ipAddress,
      deviceType: identity.deviceType,
      userAgent: identity.userAgent,
      location: identity.location,
      username: event.username.slice(0, 64),
      reason: event.reason,
      at: this.clock.now().toISOString(),
    };

    const record = await this.devices.recordStrike(identity.key, kind, details);
    if (record.status === 'allowed' || (record[kind] ?? 0) < threshold) {
      return ALLOWED;
    }

    const until = new Date(
      this.clock.now().getTime() + this.rules.blockMinutes * MINUTE,
    ).toISOString();
    const blocked = await this.devices.block(identity.key, kind, threshold, until, details);
    const logged = { deviceKey: identity.key, ...details };

    if ((blocked?.blockCount ?? 0) >= this.rules.blacklistAfterBlocks) {
      await this.devices.blacklist(identity.key, details);
      this.log.event('device-blacklisted', logged);
      return { allowed: false, permanent: true, retryAfterMinutes: 0 };
    }

    if (blocked !== undefined) {
      this.log.event('device-blocked', { ...logged, blockCount: blocked.blockCount, until });
    }

    return { allowed: false, permanent: false, retryAfterMinutes: this.rules.blockMinutes };
  }
}
