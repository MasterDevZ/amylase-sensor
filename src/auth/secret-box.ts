import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const ENCRYPTED_SECRET_PREFIX = 'enc:v1:';
const INFO = 'amylase-sensor:secret-box:v1';

const deriveAesKey = (masterKey: string, salt: Uint8Array): Buffer => {
  if (masterKey === '') {
    throw new Error('Encryption key must not be empty.');
  }
  return Buffer.from(hkdfSync('sha256', Buffer.from(masterKey, 'utf8'), salt, INFO, 32));
};

export const isEncryptedSecret = (value: string): boolean =>
  value.startsWith(ENCRYPTED_SECRET_PREFIX);

/** Encrypts a sensitive string (e.g. a TOTP seed or env secret) with AES-256-GCM + HKDF-SHA256. */
export const encryptSecret = (plaintext: string, masterKey: string): string => {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveAesKey(masterKey, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_SECRET_PREFIX}${[salt, iv, tag, ciphertext]
    .map((part) => part.toString('base64url'))
    .join('.')}`;
};

/** Decrypts an `enc:v1:...` secret and rejects tampered or malformed ciphertexts. */
export const decryptSecret = (encoded: string, masterKey: string): string => {
  if (!isEncryptedSecret(encoded)) {
    throw new Error('Secret is not encrypted with enc:v1.');
  }
  const body = encoded.slice(ENCRYPTED_SECRET_PREFIX.length);
  const parts = body.split('.');
  if (parts.length !== 4) {
    throw new Error('Malformed encrypted secret.');
  }
  const [saltB64, ivB64, tagB64, cipherB64] = parts as [string, string, string, string];
  const salt = Buffer.from(saltB64, 'base64url');
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(cipherB64, 'base64url');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Malformed encrypted secret.');
  }
  const key = deriveAesKey(masterKey, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
};
