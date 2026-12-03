/**
 * Puts the newest backup (or the folder given) back into the deployed stack: users with their
 * passwords unchanged, experiments, the device block list, and the previews and reports that are
 * still inside the retention period. Existing items and files are never overwritten, so it is safe
 * to run more than once.
 *   npm run restore [-- backups/<time>]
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
import { type BackupManifest, latestBackup, requireStackOutputs, TABLES } from './deployment';

const DAY = 86_400_000;

const main = async (): Promise<void> => {
  const outputs = requireStackOutputs();
  const folder = process.argv[2] === undefined ? latestBackup() : path.resolve(process.argv[2]);
  if (folder === undefined || !existsSync(path.join(folder, 'manifest.json'))) {
    console.log(
      'No backup found, so nothing was restored. Create the users with "npm run create-user -- <username>".',
    );
    return;
  }
  const manifest = JSON.parse(
    readFileSync(path.join(folder, 'manifest.json'), 'utf8'),
  ) as BackupManifest;
  const config = loadAppConfig(process.env);
  const region = config.env.region ?? 'us-east-1';
  const dynamo = new DynamoDBClient({ region });
  console.log(`Restoring the backup of ${manifest.createdAt} (${manifest.apiUrl}).`);

  for (const table of TABLES) {
    const items = JSON.parse(
      readFileSync(path.join(folder, `${table.name}.json`), 'utf8'),
    ) as Record<string, AttributeValue>[];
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
  const cutoff = Date.now() - config.fileRetentionDays * DAY;
  let restored = 0;
  let kept = 0;
  let expired = 0;
  for (const file of manifest.files) {
    if (Date.parse(file.lastModified) < cutoff) {
      expired += 1;
      continue;
    }
    try {
      await s3.send(
        new PutObjectCommand({
          Bucket: outputs.BucketName,
          Key: file.key,
          Body: readFileSync(path.join(folder, 'files', ...file.key.split('/'))),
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
    `  files: ${String(restored)} restored, ${String(kept)} already present, ${String(expired)} past the ${String(config.fileRetentionDays)}-day retention (left out)`,
  );
  console.log(
    `Done. ${manifest.usernames.join(' and ')} can sign in with their usual passwords at ${outputs.ApiUrl}`,
  );
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
