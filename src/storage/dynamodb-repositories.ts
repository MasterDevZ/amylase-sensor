import {
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { UserRecord, UserRepository } from '../auth/users';
import type {
  PhotoChanges,
  PhotoRecord,
  SessionChanges,
  SessionRecord,
  SessionRepository,
} from '../sessions/types';

const SESSION_ITEM = 'SESSION';
const PHOTO_PREFIX = 'PHOTO#';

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

// Items are written only by this repository, from these same record types.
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
      new GetCommand({ TableName: this.tableName, Key: { username } }),
    );
    return Item as UserRecord | undefined;
  }

  async recordFailedLogin(username: string): Promise<number> {
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: 'ADD failedAttempts :one',
        ExpressionAttributeValues: { ':one': 1 },
        ConditionExpression: 'attribute_exists(username)',
        ReturnValues: 'UPDATED_NEW',
      }),
    );
    return Number(Attributes?.failedAttempts ?? 1);
  }

  async lock(username: string, until: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression: 'SET failedAttempts = :zero, lockedUntil = :until',
        ExpressionAttributeValues: { ':zero': 0, ':until': until },
        ConditionExpression: 'attribute_exists(username)',
      }),
    );
  }

  async recordSuccessfulLogin(username: string, sessionId: string, at: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { username },
        UpdateExpression:
          'SET failedAttempts = :zero, lastSessionId = :session, lastLoginAt = :at REMOVE lockedUntil',
        ExpressionAttributeValues: { ':zero': 0, ':session': sessionId, ':at': at },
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
