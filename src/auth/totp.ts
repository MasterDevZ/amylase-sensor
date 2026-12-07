import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const SKEW_STEPS = 1;

export const encodeBase32 = (bytes: Uint8Array): string => {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31] ?? '';
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31] ?? '';
  }
  return output;
};

export const decodeBase32 = (input: string): Buffer => {
  const clean = input.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) {
      throw new Error('Invalid Base32 TOTP secret.');
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

export const generateTotpSecret = (): string => encodeBase32(randomBytes(20));

export const buildTotpUri = (username: string, secret: string, issuer = 'Amylase Sensor'): string =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(username)}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${String(TOTP_DIGITS)}&period=${String(TOTP_PERIOD_SECONDS)}`;

export const computeTotpCode = (secret: string, step: number): string => {
  const key = decodeBase32(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
};

export interface TotpVerification {
  readonly valid: boolean;
  readonly matchedStep?: number;
}

/** Verifies a 6-digit TOTP code with ±1 window tolerance and replay protection via lastStep. */
export const verifyTotpCode = (
  secret: string,
  code: string,
  nowMs: number,
  lastStep?: number,
): TotpVerification => {
  const trimmed = code.trim();
  if (!/^\d{6}$/.test(trimmed)) {
    return { valid: false };
  }
  const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
  const candidateBuf = Buffer.from(trimmed);
  for (let delta = -SKEW_STEPS; delta <= SKEW_STEPS; delta += 1) {
    const step = currentStep + delta;
    if (step < 0 || (lastStep !== undefined && step <= lastStep)) {
      continue;
    }
    const expectedBuf = Buffer.from(computeTotpCode(secret, step));
    if (timingSafeEqual(candidateBuf, expectedBuf)) {
      return { valid: true, matchedStep: step };
    }
  }
  return { valid: false };
};
