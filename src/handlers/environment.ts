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
}

const required = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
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

  const allowedUsernames = new Set(
    required(env, 'ALLOWED_USERNAMES')
      .split(',')
      .map(normalizeUsername)
      .filter((name) => name !== ''),
  );
  if (
    allowedUsernames.size === 0 ||
    ![...allowedUsernames].every((name) => USERNAME_PATTERN.test(name))
  ) {
    throw new Error('ALLOWED_USERNAMES must be a comma-separated list of usernames');
  }

  return {
    usersTable: required(env, 'USERS_TABLE'),
    sessionsTable: required(env, 'SESSIONS_TABLE'),
    devicesTable: required(env, 'DEVICES_TABLE'),
    bucketName: required(env, 'BUCKET_NAME'),
    region: required(env, 'AWS_REGION'),
    sessionMinutes,
    allowedUsernames,
    fileRetentionDays,
  };
};
