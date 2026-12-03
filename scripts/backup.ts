/**
 * Saves what the app needs to come back unchanged after the stack is deleted or the sandbox is
 * wiped: the users (with their password hashes, so passwords stay the same), every experiment, the
 * device block list, and the photo previews and reports still inside the retention period.
 *   npm run backup                 (fails when there is nothing to back up)
 *   npm run backup -- --if-present   (skips quietly instead)
 * Writes backups/<time>/ - keep it private: it holds password hashes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  type AttributeValue,
  DescribeTableCommand,
  DynamoDBClient,
  ResourceNotFoundException,
  ScanCommand,
} from '@aws-sdk/client-dynamodb';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { loadAppConfig } from '../infra/lib/config/app-config';
import {
  BACKUP_ROOT,
  type BackupFile,
  type BackupManifest,
  readStackOutputs,
  STACK_NAME,
  TABLES,
} from './deployment';

const DAY = 86_400_000;
// The app reads back only previews (for reports) and reports; originals and quarantined files are skipped.
const BACKED_UP_FILE = /\/(?:preview\.jpg|report\.pdf)$/;

const scanAll = async (
  client: DynamoDBClient,
  tableName: string,
): Promise<Record<string, AttributeValue>[]> => {
  const items: Record<string, AttributeValue>[] = [];
  let start: Record<string, AttributeValue> | undefined;
  do {
    const page = await client.send(
      new ScanCommand({ TableName: tableName, ExclusiveStartKey: start, ConsistentRead: true }),
    );
    items.push(...(page.Items ?? []));
    start = page.LastEvaluatedKey;
  } while (start !== undefined);
  return items;
};

const backupFiles = async (
  s3: S3Client,
  bucket: string,
  folder: string,
  retentionDays: number,
): Promise<BackupFile[]> => {
  const cutoff = Date.now() - retentionDays * DAY;
  const files: BackupFile[] = [];
  let token: string | undefined;
  try {
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: 'sessions/', ContinuationToken: token }),
      );
      for (const object of page.Contents ?? []) {
        const key = object.Key ?? '';
        const modified = object.LastModified ?? new Date(0);
        if (!BACKED_UP_FILE.test(key) || modified.getTime() < cutoff) {
          continue;
        }
        const { Body } = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const bytes = await Body?.transformToByteArray();
        if (bytes === undefined) {
          continue;
        }
        const target = path.join(folder, 'files', ...key.split('/'));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, bytes);
        files.push({
          key,
          size: bytes.byteLength,
          lastModified: modified.toISOString(),
          contentType: key.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
        });
      }
      token = page.NextContinuationToken;
    } while (token !== undefined);
  } catch (error) {
    if (error instanceof S3ServiceException && error.name === 'NoSuchBucket') {
      console.warn(`The bucket ${bucket} no longer exists; backing up the tables only.`);
      return files;
    }
    throw error;
  }
  return files;
};

const main = async (): Promise<void> => {
  const ifPresent = process.argv.includes('--if-present');
  const skip = (reason: string): void => {
    if (!ifPresent) {
      throw new Error(`Nothing to back up: ${reason}`);
    }
    console.log(`Backup skipped: ${reason}`);
  };
  const outputs = readStackOutputs();
  if (outputs === undefined) {
    skip(`no deployment of ${STACK_NAME} is recorded in this folder`);
    return;
  }
  const config = loadAppConfig(process.env);
  const region = config.env.region ?? 'us-east-1';
  const dynamo = new DynamoDBClient({ region });
  let account = 'unknown';
  try {
    const { Table } = await dynamo.send(
      new DescribeTableCommand({ TableName: outputs.UsersTableName }),
    );
    account = Table?.TableArn?.split(':')[4] ?? account;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      skip(`the tables of the last deployment no longer exist (${outputs.UsersTableName})`);
      return;
    }
    throw error;
  }

  const createdAt = new Date().toISOString();
  const folder = path.join(BACKUP_ROOT, createdAt.replace(/[:.]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const counts = new Map<string, number>();
  let usernames: string[] = [];
  for (const table of TABLES) {
    const items = await scanAll(dynamo, outputs[table.output]);
    writeFileSync(path.join(folder, `${table.name}.json`), JSON.stringify(items));
    counts.set(table.name, items.length);
    if (table.name === 'users') {
      usernames = items.flatMap((item) =>
        item.username?.S === undefined ? [] : [item.username.S],
      );
    }
  }
  const files = await backupFiles(
    new S3Client({ region }),
    outputs.BucketName,
    folder,
    config.fileRetentionDays,
  );
  const manifest: BackupManifest = {
    createdAt,
    stackName: STACK_NAME,
    account,
    region,
    apiUrl: outputs.ApiUrl,
    resources: outputs,
    usernames: usernames.sort(),
    itemCounts: {
      users: counts.get('users') ?? 0,
      sessions: counts.get('sessions') ?? 0,
      devices: counts.get('devices') ?? 0,
    },
    files,
  };
  writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const megabytes = files.reduce((total, file) => total + file.size, 0) / 1024 / 1024;
  console.log(
    `Backup saved to ${path.relative(process.cwd(), folder)}: users ${manifest.usernames.join(', ')}; ` +
      `${String(manifest.itemCounts.sessions)} experiment items, ${String(manifest.itemCounts.devices)} device records, ` +
      `${String(files.length)} previews/reports (${megabytes.toFixed(1)} MB).`,
  );
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
