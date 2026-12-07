import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { normalizeIpKey } from '../../src/security/device-access';
import type { StackOutputs } from '../deployment';
import { describeError } from './runner';

const EXPERIMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNED_DEVICE_COOKIE = /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;

export interface DeviceItem {
  readonly status?: string;
  readonly blockCount?: number;
  readonly blockedUntil?: string;
  readonly deviceType?: string;
  readonly ipAddress?: string;
  readonly location?: string;
  readonly usernames?: Set<string>;
  readonly maliciousUploads?: number;
}

export const describeItem = (item: unknown): string =>
  JSON.stringify(item, (_key, value: unknown) =>
    value instanceof Set ? [...(value as Set<unknown>)] : value,
  );

const rawDeviceId = (cookieValue: string | undefined): string | undefined => {
  if (cookieValue === undefined) return undefined;
  return SIGNED_DEVICE_COOKIE.test(cookieValue) ? cookieValue.split('.')[0] : undefined;
};

/** Strongly consistent reads for the checks, and a clean-up that only ever touches smoke-test data. */
export class SmokeAws {
  private readonly documents: DynamoDBDocumentClient;
  private readonly s3: S3Client;

  constructor(
    private readonly outputs: StackOutputs,
    region: string,
  ) {
    this.documents = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
    this.s3 = new S3Client({ region });
  }

  async deviceItem(deviceCookieValue: string | undefined): Promise<DeviceItem | undefined> {
    const deviceId = rawDeviceId(deviceCookieValue);
    if (deviceId === undefined) {
      return undefined;
    }
    const { Item } = await this.documents.send(
      new GetCommand({
        TableName: this.outputs.DevicesTableName,
        Key: { deviceKey: `device#${deviceId}` },
        ConsistentRead: true,
      }),
    );
    return Item as DeviceItem | undefined;
  }

  async deleteIpRecord(ipAddress: string): Promise<void> {
    const ipKey = normalizeIpKey(ipAddress);
    await this.documents.send(
      new DeleteCommand({ TableName: this.outputs.DevicesTableName, Key: { deviceKey: ipKey } }),
    );
  }

  async sessionItem(sessionId: string): Promise<Record<string, unknown> | undefined> {
    const { Item } = await this.documents.send(
      new GetCommand({
        TableName: this.outputs.SessionsTableName,
        Key: { sessionId, itemType: 'SESSION' },
        ConsistentRead: true,
      }),
    );
    return Item;
  }

  async sessionItems(sessionId: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.documents.send(
        new QueryCommand({
          TableName: this.outputs.SessionsTableName,
          KeyConditionExpression: 'sessionId = :id',
          ExpressionAttributeValues: { ':id': sessionId },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      items.push(...(page.Items ?? []));
      start = page.LastEvaluatedKey;
    } while (start !== undefined);
    return items;
  }

  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.outputs.BucketName,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      );
      keys.push(
        ...(page.Contents ?? []).flatMap((object) =>
          object.Key === undefined ? [] : [object.Key],
        ),
      );
      token = page.NextContinuationToken;
    } while (token !== undefined);
    return keys;
  }

  /** Adds a temporary user; it never replaces an existing one. */
  async addUser(
    item: Readonly<Record<string, unknown>> & { readonly username: string },
  ): Promise<void> {
    await this.documents.send(
      new PutCommand({
        TableName: this.outputs.UsersTableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(username)',
      }),
    );
  }

  /** Removes a temporary user added by the smoke test (names start with "smoke-"). */
  async removeTemporaryUser(username: string): Promise<void> {
    if (!username.startsWith('smoke-')) {
      throw new Error(`refusing to delete user ${username}`);
    }
    await this.documents.send(
      new DeleteCommand({ TableName: this.outputs.UsersTableName, Key: { username } }),
    );
  }

  /**
   * Deletes the smoke test's experiments, files and device records. Every step runs even when another
   * fails; returns what went wrong. Experiments owned by anyone but the smoke-test user are left alone.
   */
  async cleanUp(
    sessionIds: readonly string[],
    deviceCookies: readonly string[],
    smokeUsername: string,
    testIps: readonly string[] = [],
  ): Promise<string[]> {
    const problems: string[] = [];
    const attempt = async (what: string, step: () => Promise<void>): Promise<boolean> => {
      try {
        await step();
        return true;
      } catch (error) {
        problems.push(`${what}: ${describeError(error)}`);
        return false;
      }
    };
    for (const id of sessionIds) {
      if (!EXPERIMENT_ID.test(id)) {
        problems.push(`left "${id}" alone: not an experiment ID`);
        continue;
      }
      const owned = await attempt(`experiment ${id}`, async () => {
        const owner = (await this.sessionItem(id))?.username;
        if (owner !== undefined && owner !== smokeUsername) {
          throw new Error(
            `belongs to ${typeof owner === 'string' ? owner : 'another user'}, left untouched`,
          );
        }
        for (const item of await this.sessionItems(id)) {
          await this.documents.send(
            new DeleteCommand({
              TableName: this.outputs.SessionsTableName,
              Key: { sessionId: id, itemType: item.itemType as string },
            }),
          );
        }
      });
      if (!owned) {
        continue;
      }
      for (const prefix of [`sessions/${id}/`, `quarantine/${id}/`]) {
        await attempt(`files under ${prefix}`, async () => {
          await this.deleteKeys(await this.listKeys(prefix));
        });
      }
    }
    if (sessionIds.length > 0 && !smokeUsername.startsWith('smoke-')) {
      await attempt('the smoke-test user record', async () => {
        try {
          await this.documents.send(
            new UpdateCommand({
              TableName: this.outputs.UsersTableName,
              Key: { username: smokeUsername },
              UpdateExpression: 'REMOVE lastSessionId',
              ConditionExpression: 'attribute_exists(username)',
            }),
          );
        } catch (error) {
          if (!(error instanceof ConditionalCheckFailedException)) {
            throw error;
          }
        }
      });
    }
    for (const cookieVal of deviceCookies) {
      const deviceId = rawDeviceId(cookieVal);
      if (deviceId === undefined) {
        problems.push(`left device "${cookieVal}" alone: invalid device cookie`);
        continue;
      }
      await attempt(`device record ${deviceId.slice(0, 6)}...`, async () => {
        await this.documents.send(
          new DeleteCommand({
            TableName: this.outputs.DevicesTableName,
            Key: { deviceKey: `device#${deviceId}` },
          }),
        );
      });
    }
    for (const ip of testIps) {
      await attempt(`IP record ${ip}`, () => this.deleteIpRecord(ip));
    }
    return problems;
  }

  /** Lists anything the smoke test created that is still there. */
  async leftovers(
    sessionIds: readonly string[],
    deviceCookies: readonly string[],
    smokeUsername: string,
  ): Promise<string[]> {
    const found: string[] = [];
    for (const id of sessionIds.filter((sessionId) => EXPERIMENT_ID.test(sessionId))) {
      const items = await this.sessionItems(id);
      if (items.length > 0) {
        found.push(`${String(items.length)} item(s) of experiment ${id}`);
      }
      for (const prefix of [`sessions/${id}/`, `quarantine/${id}/`]) {
        const keys = await this.listKeys(prefix);
        if (keys.length > 0) {
          found.push(`${String(keys.length)} file(s) under ${prefix}`);
        }
      }
    }
    if (sessionIds.length > 0 && !smokeUsername.startsWith('smoke-')) {
      const { Item } = await this.documents.send(
        new GetCommand({
          TableName: this.outputs.UsersTableName,
          Key: { username: smokeUsername },
          ConsistentRead: true,
        }),
      );
      const last: unknown = Item?.lastSessionId;
      if (typeof last === 'string' && sessionIds.includes(last)) {
        found.push('the smoke-test user still points at a deleted experiment');
      }
    }
    for (const cookieVal of deviceCookies) {
      if ((await this.deviceItem(cookieVal)) !== undefined) {
        found.push(`device record ${cookieVal.slice(0, 6)}...`);
      }
    }
    return found;
  }

  private async deleteKeys(keys: readonly string[]): Promise<void> {
    for (let start = 0; start < keys.length; start += 1000) {
      const { Errors } = await this.s3.send(
        new DeleteObjectsCommand({
          Bucket: this.outputs.BucketName,
          Delete: { Objects: keys.slice(start, start + 1000).map((Key) => ({ Key })) },
        }),
      );
      if (Errors !== undefined && Errors.length > 0) {
        throw new Error(
          Errors.map((error) => `${error.Key ?? '?'}: ${error.Code ?? 'error'}`).join('; '),
        );
      }
    }
  }
}
