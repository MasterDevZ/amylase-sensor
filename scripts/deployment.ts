import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { decryptSecret, isEncryptedSecret } from '../src/auth/secret-box';
import { readSecretsManagerValue } from '../src/platform/secrets-manager';

export const ROOT = path.join(__dirname, '..');
/** Set STACK_NAME and CDK_OUTPUTS_FILE to rehearse a redeploy as a separate copy of the stack. */
export const STACK_NAME = process.env.STACK_NAME ?? 'AmylaseSensorStack';
const OUTPUTS_FILE = process.env.CDK_OUTPUTS_FILE ?? path.join(ROOT, 'cdk-outputs.json');

export interface StackOutputs {
  readonly ApiUrl: string;
  readonly UsersTableName: string;
  readonly SessionsTableName: string;
  readonly DevicesTableName: string;
  readonly BucketName: string;
  readonly SigningSecretArn?: string;
}

/** The deployed stack's outputs (written by `npm run deploy`), or undefined if there are none. */
export const readStackOutputs = (): StackOutputs | undefined => {
  if (!existsSync(OUTPUTS_FILE)) {
    return undefined;
  }
  const outputs = (
    JSON.parse(readFileSync(OUTPUTS_FILE, 'utf8')) as Partial<Record<string, Partial<StackOutputs>>>
  )[STACK_NAME];
  return outputs?.ApiUrl === undefined ||
    outputs.UsersTableName === undefined ||
    outputs.SessionsTableName === undefined ||
    outputs.DevicesTableName === undefined ||
    outputs.BucketName === undefined
    ? undefined
    : (outputs as StackOutputs);
};

export const requireStackOutputs = (): StackOutputs => {
  const outputs = readStackOutputs();
  if (outputs === undefined) {
    throw new Error(
      `Outputs for ${STACK_NAME} not found in ${OUTPUTS_FILE}; deploy first (npm run deploy).`,
    );
  }
  return outputs;
};

/** Store backups outside synced/project folders by default; keep them encrypted and private. */
export const BACKUP_ROOT =
  process.env.BACKUP_DIR !== undefined && process.env.BACKUP_DIR !== ''
    ? path.resolve(process.env.BACKUP_DIR)
    : path.join(os.homedir(), '.amylase-sensor-backups');

export const BACKUP_RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS ?? '30');

/** Every table the app needs, with its partition key. */
export const TABLES = [
  { name: 'users', output: 'UsersTableName', key: 'username' },
  { name: 'sessions', output: 'SessionsTableName', key: 'sessionId' },
  { name: 'devices', output: 'DevicesTableName', key: 'deviceKey' },
] as const;

export interface BackupFile {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
  readonly contentType: string;
  readonly sha256: string;
}

export interface BackupManifest {
  readonly version: 2;
  readonly createdAt: string;
  readonly stackName: string;
  readonly region: string;
  readonly apiUrl: string;
  readonly resources?: StackOutputs;
  readonly usernames: readonly string[];
  readonly itemCounts: Readonly<Record<(typeof TABLES)[number]['name'], number>>;
  readonly tableChecksums: Readonly<Record<(typeof TABLES)[number]['name'], string>>;
  readonly files: readonly BackupFile[];
  readonly manifestHmac?: string;
}

export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

const MAGIC = Buffer.from('AMYLASE_ENC_V1');

export const encryptBytes = (plaintext: Uint8Array, passphrase: string): Buffer => {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, salt, iv, tag, ciphertext]);
};

export const decryptBytes = (payload: Uint8Array, passphrase: string): Buffer => {
  const buf = Buffer.from(payload);
  if (buf.length < MAGIC.length + 16 + 12 + 16 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('Backup file is not a valid encrypted archive.');
  }
  let offset = MAGIC.length;
  const salt = buf.subarray(offset, offset + 16);
  offset += 16;
  const iv = buf.subarray(offset, offset + 12);
  offset += 12;
  const tag = buf.subarray(offset, offset + 16);
  offset += 16;
  const ciphertext = buf.subarray(offset);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
};

export const signManifest = (
  manifest: Omit<BackupManifest, 'manifestHmac'>,
  passphrase: string,
): string =>
  createHmac('sha256', createHash('sha256').update(passphrase).digest())
    .update(JSON.stringify(manifest))
    .digest('hex');

export const verifyManifest = (manifest: BackupManifest, passphrase: string): boolean => {
  if (manifest.manifestHmac === undefined) {
    return false;
  }
  const { manifestHmac, ...unsigned } = manifest;
  const expected = Buffer.from(signManifest(unsigned, passphrase), 'hex');
  const actual = Buffer.from(manifestHmac, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};

export const resolveEnvSecretKey = (): string => {
  const filePath = process.env.ENV_SECRET_KEY_FILE;
  if (filePath !== undefined && filePath !== '') {
    return readFileSync(filePath, 'utf8').trim();
  }
  const direct = process.env.ENV_SECRET_KEY;
  if (direct !== undefined && direct !== '') {
    return direct;
  }
  throw new Error(
    'Provide ENV_SECRET_KEY_FILE or ENV_SECRET_KEY to decrypt encrypted env secrets.',
  );
};

export const readSigningSecret = async (
  region: string,
  outputs?: Pick<StackOutputs, 'SigningSecretArn'>,
): Promise<string> => {
  const envArn = process.env.SIGNING_SECRET_ARN?.trim();
  const arn = envArn !== undefined && envArn !== '' ? envArn : outputs?.SigningSecretArn;
  if (arn !== undefined && arn !== '') {
    const s3 = new S3Client({ region });
    return readSecretsManagerValue(arn, region, () => s3.config.credentials());
  }
  const direct = process.env.SIGNING_SECRET;
  if (direct !== undefined && direct !== '') {
    if (!isEncryptedSecret(direct)) {
      throw new Error(
        'Refusing plaintext SIGNING_SECRET in environment variable. Use SIGNING_SECRET_ARN or encrypt with npm run encrypt-secret.',
      );
    }
    return decryptSecret(direct, resolveEnvSecretKey());
  }
  throw new Error('Provide SigningSecretArn (from deploy outputs) or SIGNING_SECRET_ARN.');
};

export const readSecretInput = (
  prompt: string,
  envFileKey: string,
  envValueKey: string,
): Promise<string> => {
  const filePath = process.env[envFileKey];
  if (filePath !== undefined && filePath !== '') {
    return Promise.resolve(readFileSync(filePath, 'utf8').trim());
  }
  const direct = process.env[envValueKey];
  if (direct !== undefined && direct !== '') {
    if (!isEncryptedSecret(direct)) {
      return Promise.reject(
        new Error(
          `Refusing plaintext secret in ${envValueKey}. Use ${envFileKey}, an interactive prompt, or an enc:v1: encrypted value (npm run encrypt-secret).`,
        ),
      );
    }
    try {
      return Promise.resolve(decryptSecret(direct, resolveEnvSecretKey()));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      reject(new Error(`Provide ${envFileKey} or run in an interactive terminal.`));
      return;
    }
    let value = '';
    const finish = (error?: Error): void => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write('\n');
      if (error === undefined) {
        resolve(value);
      } else {
        reject(error);
      }
    };
    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u0003') {
          finish(new Error('Cancelled.'));
          return;
        }
        value =
          character === '\u007f' || character === '\b' ? value.slice(0, -1) : value + character;
      }
    };
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    input.on('data', onData);
  });
};

/** The newest complete backup folder (the manifest is written last), if any. */
export const latestBackup = (): string | undefined =>
  existsSync(BACKUP_ROOT)
    ? readdirSync(BACKUP_ROOT)
        .filter((name) => existsSync(path.join(BACKUP_ROOT, name, 'manifest.json')))
        .sort()
        .map((name) => path.join(BACKUP_ROOT, name))
        .pop()
    : undefined;
