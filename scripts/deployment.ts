import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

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

/** Backups hold password hashes: the folder is git-ignored and must stay private. */
export const BACKUP_ROOT = path.join(ROOT, 'backups');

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
}

export interface BackupManifest {
  readonly createdAt: string;
  readonly stackName: string;
  readonly account: string;
  readonly region: string;
  readonly apiUrl: string;
  /** The backed-up deployment's tables and bucket, to recognise leftovers in the account later. */
  readonly resources?: StackOutputs;
  readonly usernames: readonly string[];
  readonly itemCounts: Readonly<Record<(typeof TABLES)[number]['name'], number>>;
  readonly files: readonly BackupFile[];
}

/** The newest complete backup folder (the manifest is written last), if any. */
export const latestBackup = (): string | undefined =>
  existsSync(BACKUP_ROOT)
    ? readdirSync(BACKUP_ROOT)
        .filter((name) => existsSync(path.join(BACKUP_ROOT, name, 'manifest.json')))
        .sort()
        .map((name) => path.join(BACKUP_ROOT, name))
        .pop()
    : undefined;
