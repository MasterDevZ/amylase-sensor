/**
 * Saves an encrypted, integrity-signed backup of users, experiments, device records, and active
 * previews/reports outside synced folders, and prunes backups older than BACKUP_RETENTION_DAYS.
 *   npm run backup
 *   npm run backup -- --if-present
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  BACKUP_RETENTION_DAYS,
  BACKUP_ROOT,
  type BackupFile,
  type BackupManifest,
  encryptBytes,
  readSecretInput,
  readStackOutputs,
  sha256Hex,
  signManifest,
  STACK_NAME,
  TABLES,
} from './deployment';

const DAY = 86_400_000;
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
  passphrase: string,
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
        const encrypted = encryptBytes(bytes, passphrase);
        const target = path.join(folder, 'files', ...`${key}.enc`.split('/'));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, encrypted, { mode: 0o600 });
        files.push({
          key,
          size: bytes.byteLength,
          lastModified: modified.toISOString(),
          contentType: key.endsWith('.pdf') ? 'application/pdf' : 'image/jpeg',
          sha256: sha256Hex(encrypted),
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

const pruneOldBackups = (retentionDays: number): void => {
  if (!existsSync(BACKUP_ROOT) || !Number.isFinite(retentionDays) || retentionDays < 1) {
    return;
  }
  const cutoff = Date.now() - retentionDays * DAY;
  for (const entry of readdirSync(BACKUP_ROOT)) {
    const manifestPath = path.join(BACKUP_ROOT, entry, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { createdAt?: string };
      if (manifest.createdAt !== undefined && Date.parse(manifest.createdAt) < cutoff) {
        rmSync(path.join(BACKUP_ROOT, entry), { recursive: true, force: true });
      }
    } catch {
      // Leave unreadable entries alone.
    }
  }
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
  try {
    await dynamo.send(new DescribeTableCommand({ TableName: outputs.UsersTableName }));
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      skip(`the tables of the last deployment no longer exist (${outputs.UsersTableName})`);
      return;
    }
    throw error;
  }

  const passphrase = await readSecretInput(
    'Backup encryption passphrase (at least 12 characters): ',
    'BACKUP_PASSPHRASE_FILE',
    'BACKUP_PASSPHRASE',
  );
  if (passphrase.length < 12) {
    throw new Error('Backup passphrase must have at least 12 characters.');
  }

  const createdAt = new Date().toISOString();
  const folder = path.join(BACKUP_ROOT, createdAt.replace(/[:.]/g, '-'));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const counts = new Map<(typeof TABLES)[number]['name'], number>();
  const checksums = new Map<(typeof TABLES)[number]['name'], string>();
  let usernames: string[] = [];
  for (const table of TABLES) {
    const items = await scanAll(dynamo, outputs[table.output]);
    const encrypted = encryptBytes(Buffer.from(JSON.stringify(items), 'utf8'), passphrase);
    writeFileSync(path.join(folder, `${table.name}.json.enc`), encrypted, { mode: 0o600 });
    counts.set(table.name, items.length);
    checksums.set(table.name, sha256Hex(encrypted));
    if (table.name === 'users') {
      usernames = items.flatMap((item) =>
        item.username?.S === undefined || item.username.S.startsWith('passkey#')
          ? []
          : [item.username.S],
      );
    }
  }
  const files = await backupFiles(
    new S3Client({ region }),
    outputs.BucketName,
    folder,
    config.fileRetentionDays,
    passphrase,
  );
  const unsignedManifest: Omit<BackupManifest, 'manifestHmac'> = {
    version: 2,
    createdAt,
    stackName: STACK_NAME,
    region,
    apiUrl: outputs.ApiUrl,
    resources: outputs,
    usernames: usernames.sort(),
    itemCounts: {
      users: counts.get('users') ?? 0,
      sessions: counts.get('sessions') ?? 0,
      devices: counts.get('devices') ?? 0,
    },
    tableChecksums: {
      users: checksums.get('users') ?? '',
      sessions: checksums.get('sessions') ?? '',
      devices: checksums.get('devices') ?? '',
    },
    files,
  };
  const manifest: BackupManifest = {
    ...unsignedManifest,
    manifestHmac: signManifest(unsignedManifest, passphrase),
  };
  writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2), {
    mode: 0o600,
  });
  pruneOldBackups(BACKUP_RETENTION_DAYS);

  const megabytes = files.reduce((total, file) => total + file.size, 0) / 1024 / 1024;
  console.log(
    `Encrypted backup saved to ${folder}: ${String(manifest.usernames.length)} user(s), ` +
      `${String(manifest.itemCounts.sessions)} experiment items, ${String(manifest.itemCounts.devices)} device records, ` +
      `${String(files.length)} previews/reports (${megabytes.toFixed(1)} MB).`,
  );
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
