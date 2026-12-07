/**
 * Verifies the encrypted backup's HMAC signature, SHA-256 checksums, and AES-256-GCM auth tags
 * before restoring users, experiments, device records, and previews/reports. Never overwrites.
 *   npm run restore [-- <backup-folder>]
 */
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
  type AttributeValue,
  ConditionalCheckFailedException,
  DynamoDBClient,
  PutItemCommand,
} from '@aws-sdk/client-dynamodb';
import { PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { loadAppConfig } from '../infra/lib/config/app-config';
import {
  type BackupManifest,
  decryptBytes,
  latestBackup,
  readSecretInput,
  requireStackOutputs,
  sha256Hex,
  TABLES,
  verifyManifest,
} from './deployment';

const DAY = 86_400_000;

const main = async (): Promise<void> => {
  const outputs = requireStackOutputs();
  const folder = process.argv[2] === undefined ? latestBackup() : path.resolve(process.argv[2]);
  if (folder === undefined || !existsSync(path.join(folder, 'manifest.json'))) {
    console.log(
      'No backup found, so nothing was restored. Create users with "npm run create-user -- <username>".',
    );
    return;
  }
  const manifest = JSON.parse(
    readFileSync(path.join(folder, 'manifest.json'), 'utf8'),
  ) as BackupManifest;
  const passphrase = await readSecretInput(
    'Backup encryption passphrase: ',
    'BACKUP_PASSPHRASE_FILE',
    'BACKUP_PASSPHRASE',
  );
  if (!verifyManifest(manifest, passphrase)) {
    throw new Error('Backup integrity check failed: invalid passphrase or tampered manifest.');
  }

  // Verify and decrypt every table and active file before writing anything to AWS.
  const decodedTables = new Map<string, Record<string, AttributeValue>[]>();
  for (const table of TABLES) {
    const encrypted = readFileSync(path.join(folder, `${table.name}.json.enc`));
    if (sha256Hex(encrypted) !== manifest.tableChecksums[table.name]) {
      throw new Error(`Checksum mismatch for ${table.name}.json.enc.`);
    }
    const items = JSON.parse(decryptBytes(encrypted, passphrase).toString('utf8')) as Record<
      string,
      AttributeValue
    >[];
    decodedTables.set(table.name, items);
  }

  const config = loadAppConfig(process.env);
  const cutoff = Date.now() - config.fileRetentionDays * DAY;
  const decodedFiles = new Map<string, Buffer>();
  for (const file of manifest.files) {
    if (Date.parse(file.lastModified) < cutoff) {
      continue;
    }
    const encrypted = readFileSync(path.join(folder, 'files', ...`${file.key}.enc`.split('/')));
    if (sha256Hex(encrypted) !== file.sha256) {
      throw new Error(`Checksum mismatch for ${file.key}.`);
    }
    decodedFiles.set(file.key, decryptBytes(encrypted, passphrase));
  }

  const region = config.env.region ?? 'us-east-1';
  const dynamo = new DynamoDBClient({ region });
  console.log(`Restoring verified backup from ${manifest.createdAt}.`);

  for (const table of TABLES) {
    const items = decodedTables.get(table.name) ?? [];
    let restored = 0;
    let kept = 0;
    for (const item of items) {
      try {
        await dynamo.send(
          new PutItemCommand({
            TableName: outputs[table.output],
            Item: item,
            ConditionExpression: 'attribute_not_exists(#key)',
            ExpressionAttributeNames: { '#key': table.key },
          }),
        );
        restored += 1;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) {
          throw error;
        }
        kept += 1;
      }
    }
    console.log(
      `  ${table.name}: ${String(restored)} restored${kept > 0 ? `, ${String(kept)} already present (kept)` : ''}`,
    );
  }

  const s3 = new S3Client({ region });
  let restored = 0;
  let kept = 0;
  let expired = 0;
  for (const file of manifest.files) {
    const body = decodedFiles.get(file.key);
    if (body === undefined) {
      expired += 1;
      continue;
    }
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: outputs.BucketName,
          Key: file.key,
          Body: body,
          ContentType: file.contentType,
          IfNoneMatch: '*',
        }),
      );
      restored += 1;
    } catch (error) {
      if (!(error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412)) {
        throw error;
      }
      kept += 1;
    }
  }
  console.log(
    `  files: ${String(restored)} restored, ${String(kept)} already present, ${String(expired)} past retention (left out)`,
  );
  console.log(`Done. Existing users can sign in at ${outputs.ApiUrl}`);
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
