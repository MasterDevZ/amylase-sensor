import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { progressiveDelaySeconds } from '../auth/auth-service';
import type { AttemptCheck, UserRecord, UserRepository } from '../auth/users';
import type { PasskeyCredential } from '../auth/webauthn';
import type {
  PhotoChanges,
  PhotoRecord,
  SessionChanges,
  SessionRecord,
  SessionRepository,
} from '../sessions/types';

const SESSION_ITEM = 'SESSION';
const PHOTO_PREFIX = 'PHOTO#';
const PASSKEY_KEY_PREFIX = 'passkey#';

interface UpdateParts {
  readonly UpdateExpression: string;
  readonly ExpressionAttributeNames: Record<string, string>;
  readonly ExpressionAttributeValues: Record<string, unknown>;
}

/** Builds "SET #a = :a, ..." from the defined values of "changes". */
export const setExpression = (changes: Readonly<Record<string, unknown>>): UpdateParts => {
  const entries = Object.entries(changes).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    throw new Error('No changes to apply.');
  }
  return {
    UpdateExpression: `SET ${entries.map(([name]) => `#${name} = :${name}`).join(', ')}`,
    ExpressionAttributeNames: Object.fromEntries(entries.map(([name]) => [`#${name}`, name])),
    ExpressionAttributeValues: Object.fromEntries(
      entries.map(([name, value]) => [`:${name}`, value]),
    ),
  };
};

const stripItemType = (item: Record<string, unknown>): Record<string, unknown> => {
  const { itemType: _itemType, ...rest } = item;
  return rest;
};

const asSession = (item: Record<string, unknown>): SessionRecord =>
  stripItemType(item) as unknown as SessionRecord;
const asPhoto = (item: Record<string, unknown>): PhotoRecord =>
  stripItemType(item) as unknown as PhotoRecord;

export class DynamoDbUserRepository implements UserRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async find(username: string): Promise<UserRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { username }, ConsistentRead: true }),
    );
    return Item as UserRecord | undefined;
  }

  async findByCredentialId(credentialId: string): Promise<UserRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { username: `${PASSKEY_KEY_PREFIX}${credentialId}` },
        ConsistentRead: true,
      }),
    );
    const targetUsername: unknown = Item?.targetUsername;
    return typeof targetUsername === 'string' ? this.find(targetUsername) : undefined;
  }

  async beginLoginAttempt(
    username: string,
    nowIso: string,
    maxFreeAttempts: number,
    maxDelaySeconds: number,
  ): Promise<AttemptCheck> {
    const existing = await this.find(username);
    if (existing === undefined) {
      throw new Error(`No user ${username}`);
    }
    const nowMs = Date.parse(nowIso);
    const hadExpiredDelay =
      existing.lockedUntil !== undefined && Date.parse(existing.lockedUntil) <= nowMs;
    const nextCount = (existing.failedAttempts ?? 0) + 1;
    const nextDelay = progressiveDelaySeconds(nextCount, maxFreeAttempts, maxDelaySeconds);
    const nextLockedUntil =
      nextDelay > 0 ? new Date(nowMs + nextDelay * 1000).toISOString() : undefined;

    try {
      const { Attributes } = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { username },
          UpdateExpression: `SET lastAttemptAt = :now${
            nextLockedUntil === undefined ? '' : ', lockedUntil = :nextLock'
          } ADD failedAttempts :one`,
          ConditionExpression:
            'attribute_exists(username) AND (attribute_not_exists(lockedUntil) OR lockedUntil <= :now)',
          ExpressionAttributeValues: {
            ':one': 1,
            ':now': nowIso,
            ...(nextLockedUntil === undefined ? {} : { ':nextLock': nextLockedUntil }),
          },
          ReturnValues: 'UPDATED_NEW',
        }),
      );
      const attemptCount = Number(Attributes?.failedAttempts ?? nextCount);
      if (attemptCount > maxFreeAttempts && !hadExpiredDelay) {
        return { allowed: false, retryAfterSeconds: nextDelay, attemptCount };
      }
      return { allowed: true, retryAfterSeconds: 0, attemptCount };
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) {
        throw error;
      }
      const user = await this.find(username);
      const lockedMs = user?.lockedUntil === undefined ? 0 : Date.parse(user.lockedUntil);
      const remainingSeconds = Math.max(1, Math.ceil((lockedMs - nowMs) / 1000));
      return {
        allowed: false,
        retryAfterSeconds: remainingSeconds,
        attemptCount: user?.failedAttempts ?? 0,
      };
    }
  }

  async lock(username: string, until: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: 'SET lockedUntil = :until',
        ExpressionAttributeValues: { ':until': until },
        ConditionExpression: 'attribute_exists(username)',
      }),
    );
  }

  async recordSuccessfulLogin(
    username: string,
    sessionId: string,
    at: string,
    totpStep?: number,
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: `SET failedAttempts = :zero, lastSessionId = :session, lastLoginAt = :at${
          totpStep === undefined ? '' : ', lastTotpStep = :step'
        } REMOVE lockedUntil`,
        ExpressionAttributeValues: {
          ':zero': 0,
          ':session': sessionId,
          ':at': at,
          ...(totpStep === undefined ? {} : { ':step': totpStep }),
        },
        ConditionExpression: 'attribute_exists(username)',
      }),
    );
  }

  async addPasskey(username: string, passkey: PasskeyCredential): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: 'SET passkeys = list_append(if_not_exists(passkeys, :empty), :item)',
        ExpressionAttributeValues: { ':empty': [], ':item': [passkey] },
        ConditionExpression: 'attribute_exists(username)',
      }),
    );
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username: `${PASSKEY_KEY_PREFIX}${passkey.credentialId}` },
        UpdateExpression: 'SET targetUsername = :user, createdAt = :at',
        ExpressionAttributeValues: { ':user': username, ':at': passkey.createdAt },
      }),
    );
  }

  async updatePasskeyCounter(
    username: string,
    credentialId: string,
    counter: number,
  ): Promise<void> {
    const user = await this.find(username);
    if (user?.passkeys === undefined) {
      return;
    }
    const index = user.passkeys.findIndex((item) => item.credentialId === credentialId);
    if (index < 0) {
      return;
    }
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: `SET passkeys[${String(index)}].#counter = :counter`,
        ExpressionAttributeNames: { '#counter': 'counter' },
        ExpressionAttributeValues: { ':counter': counter },
        ConditionExpression: 'attribute_exists(username)',
      }),
    );
  }
}

/** One item per session ('SESSION') plus one per photo ('PHOTO#<id>'), all under the session UUID. */
export class DynamoDbSessionRepository implements SessionRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async createSession(session: SessionRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...session, itemType: SESSION_ITEM },
        ConditionExpression: 'attribute_not_exists(sessionId)',
      }),
    );
  }

  async findSession(sessionId: string): Promise<SessionRecord | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { sessionId, itemType: SESSION_ITEM },
      }),
    );
    return Item === undefined ? undefined : asSession(Item);
  }

  async updateSession(sessionId: string, changes: SessionChanges): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { sessionId, itemType: SESSION_ITEM },
        ConditionExpression: 'attribute_exists(sessionId)',
        ...setExpression(changes),
      }),
    );
  }

  async putPhoto(photo: PhotoRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { ...photo, itemType: `${PHOTO_PREFIX}${photo.photoId}` },
      }),
    );
  }

  async updatePhoto(sessionId: string, photoId: string, changes: PhotoChanges): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { sessionId, itemType: `${PHOTO_PREFIX}${photoId}` },
        ConditionExpression: 'attribute_exists(sessionId)',
        ...setExpression(changes),
      }),
    );
  }

  async listPhotos(sessionId: string): Promise<PhotoRecord[]> {
    const photos: PhotoRecord[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'sessionId = :session AND begins_with(itemType, :prefix)',
          ExpressionAttributeValues: { ':session': sessionId, ':prefix': PHOTO_PREFIX },
          ExclusiveStartKey: startKey,
        }),
      );
      photos.push(...(page.Items ?? []).map(asPhoto));
      startKey = page.LastEvaluatedKey;
    } while (startKey !== undefined);
    return photos.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
