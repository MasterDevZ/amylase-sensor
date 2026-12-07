import { readFileSync } from 'node:fs';
import { decryptSecret, isEncryptedSecret } from '../auth/secret-box';
import { normalizeUsername, USERNAME_PATTERN } from '../auth/users';

export interface AppEnvironment {
  readonly usersTable: string;
  readonly sessionsTable: string;
  readonly devicesTable: string;
  readonly bucketName: string;
  readonly region: string;
  readonly sessionMinutes: number;
  readonly allowedUsernames: ReadonlySet<string>;
  readonly fileRetentionDays: number;
  readonly signingSecret?: string;
  readonly signingSecretArn?: string;
  readonly basePath?: string;
  readonly publicOrigin?: string;
  readonly originVerifySecret?: string;
  readonly originVerifySecretArn?: string;
  readonly appleWebCredentialsApps?: readonly string[];
}

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
};

const optional = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

const resolveEnvEncryptionKey = (env: NodeJS.ProcessEnv): string => {
  const keyFile = optional(env, 'ENV_SECRET_KEY_FILE');
  if (keyFile !== undefined) {
    return readFileSync(keyFile, 'utf8').trim();
  }
  return optional(env, 'ENV_SECRET_KEY') ?? '';
};

const decryptIfEncrypted = (
  value: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined => {
  if (value === undefined || !isEncryptedSecret(value)) {
    return value;
  }
  const key = resolveEnvEncryptionKey(env);
  if (key === '') {
    throw new Error('ENV_SECRET_KEY or ENV_SECRET_KEY_FILE is required to decrypt env secrets.');
  }
  return decryptSecret(value, key);
};

export const readEnvironment = (env: NodeJS.ProcessEnv): AppEnvironment => {
  const sessionMinutes = Number(env.SESSION_MINUTES ?? '60');
  if (!Number.isInteger(sessionMinutes) || sessionMinutes < 1) {
    throw new Error('SESSION_MINUTES must be a positive whole number');
  }

  const fileRetentionDays = Number(env.FILE_RETENTION_DAYS ?? '7');
  if (!Number.isInteger(fileRetentionDays) || fileRetentionDays < 1) {
    throw new Error('FILE_RETENTION_DAYS must be a positive whole number');
  }

  const rawAllowed = (env.ALLOWED_USERNAMES ?? '').trim();
  const allowedUsernames = new Set(
    rawAllowed === ''
      ? []
      : rawAllowed
          .split(',')
          .map(normalizeUsername)
          .filter((name) => name !== ''),
  );
  if (
    rawAllowed !== '' &&
    (allowedUsernames.size === 0 ||
      ![...allowedUsernames].every((name) => USERNAME_PATTERN.test(name)))
  ) {
    throw new Error('ALLOWED_USERNAMES must be a comma-separated list of usernames');
  }

  const basePath = optional(env, 'APP_BASE_PATH');
  const publicOrigin = optional(env, 'PUBLIC_ORIGIN');
  const signingSecretArn = optional(env, 'SIGNING_SECRET_ARN');
  const signingSecret = decryptIfEncrypted(optional(env, 'SIGNING_SECRET'), env);
  if (signingSecretArn === undefined && signingSecret === undefined) {
    throw new Error('Missing required environment variable SIGNING_SECRET or SIGNING_SECRET_ARN');
  }
  const originVerifySecretArn = optional(env, 'ORIGIN_VERIFY_SECRET_ARN');
  const originVerifySecret = decryptIfEncrypted(optional(env, 'ORIGIN_VERIFY_SECRET'), env);
  const rawAppleApps = optional(env, 'APPLE_WEBCREDENTIALS_APPS');
  const appleWebCredentialsApps =
    rawAppleApps === undefined
      ? undefined
      : rawAppleApps
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item !== '');

  return {
    usersTable: required(env, 'USERS_TABLE'),
    sessionsTable: required(env, 'SESSIONS_TABLE'),
    devicesTable: required(env, 'DEVICES_TABLE'),
    bucketName: required(env, 'BUCKET_NAME'),
    region: required(env, 'AWS_REGION'),
    sessionMinutes,
    allowedUsernames,
    fileRetentionDays,
    ...(signingSecret === undefined ? {} : { signingSecret }),
    ...(signingSecretArn === undefined ? {} : { signingSecretArn }),
    ...(basePath === undefined ? {} : { basePath }),
    ...(publicOrigin === undefined ? {} : { publicOrigin }),
    ...(originVerifySecret === undefined ? {} : { originVerifySecret }),
    ...(originVerifySecretArn === undefined ? {} : { originVerifySecretArn }),
    ...(appleWebCredentialsApps === undefined ? {} : { appleWebCredentialsApps }),
  };
};
