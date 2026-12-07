import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type {
  DeviceDetails,
  DeviceRecord,
  DeviceRepository,
  StrikeKind,
} from '../security/device-access';

const NAMES = { '#status': 'status', '#location': 'location', '#ttl': 'ttl' } as const;
const MAX_BATCH_RETRIES = 3;

const hasUser = (details: DeviceDetails): boolean =>
  details.username !== undefined && details.username !== '';

/**
 * One item per device ('device#<cookie id>') or IP ('ip#<address>'). Administrators can view,
 * edit or delete items in the DynamoDB console: set "status" to "allowed" to trust a device,
 * "blacklisted" to ban it, or delete the item to reset it.
 */
export class DynamoDbDeviceRepository implements DeviceRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
  ) {}

  async findMany(deviceKeys: readonly string[]): Promise<DeviceRecord[]> {
    if (deviceKeys.length === 0) {
      return [];
    }
    const items: DeviceRecord[] = [];
    let pendingKeys: Record<string, unknown>[] = deviceKeys.map((deviceKey) => ({ deviceKey }));

    for (let attempt = 0; attempt <= MAX_BATCH_RETRIES && pendingKeys.length > 0; attempt += 1) {
      const result = await this.client.send(
        new BatchGetCommand({
          RequestItems: {
            [this.tableName]: { Keys: pendingKeys, ConsistentRead: true },
          },
        }),
      );
      items.push(...((result.Responses?.[this.tableName] ?? []) as DeviceRecord[]));
      const unprocessed = result.UnprocessedKeys?.[this.tableName]?.Keys;
      pendingKeys = unprocessed ?? [];
    }

    if (pendingKeys.length > 0) {
      // Fail closed rather than treating an unreadable/throttled device record as allowed.
      throw new Error('DynamoDB throttled device lookup (UnprocessedKeys remaining).');
    }
    return items;
  }

  async recordStrike(
    deviceKey: string,
    kind: StrikeKind,
    details: DeviceDetails,
  ): Promise<DeviceRecord> {
    const user = hasUser(details);
    const hasTtl = details.ttl !== undefined;
    const { Attributes } = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { deviceKey },
        UpdateExpression: [
          'SET #status = if_not_exists(#status, :watch), firstSeenAt = if_not_exists(firstSeenAt, :at),',
          'lastSeenAt = :at, ipAddress = :ip, deviceType = :type, userAgent = :ua, #location = :loc,',
          `lastReason = :reason${user ? ', lastUsername = :user' : ''}${hasTtl ? ', #ttl = if_not_exists(#ttl, :ttl)' : ''}`,
          `ADD #kind :one, ipAddresses :ips${user ? ', usernames :users' : ''}`,
        ].join(' '),
        ExpressionAttributeNames: {
          ...NAMES,
          '#kind': kind,
          ...(hasTtl ? {} : {}),
        },
        ExpressionAttributeValues: {
          ':watch': 'watch',
          ':at': details.at,
          ':ip': details.ipAddress,
          ':ips': new Set([details.ipAddress]),
          ':type': details.deviceType,
          ':ua': details.userAgent,
          ':loc': details.location,
          ':reason': details.reason,
          ':one': 1,
          ...(hasTtl ? { ':ttl': details.ttl } : {}),
          ...(user ? { ':user': details.username, ':users': new Set([details.username]) } : {}),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return (Attributes ?? { deviceKey }) as DeviceRecord;
  }

  async block(
    deviceKey: string,
    kind: StrikeKind,
    minimum: number,
    until: string,
    details: DeviceDetails,
  ): Promise<DeviceRecord | undefined> {
    try {
      const { Attributes } = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { deviceKey },
          UpdateExpression:
            'SET #status = :blocked, blockedUntil = :until, lastBlockedAt = :at, lastReason = :reason, #kind = :zero ADD blockCount :one',
          ConditionExpression:
            '#kind >= :minimum AND #status <> :allowed AND #status <> :blacklisted',
          ExpressionAttributeNames: { '#status': 'status', '#kind': kind },
          ExpressionAttributeValues: {
            ':blocked': 'blocked',
            ':allowed': 'allowed',
            ':blacklisted': 'blacklisted',
            ':until': until,
            ':at': details.at,
            ':reason': details.reason,
            ':zero': 0,
            ':one': 1,
            ':minimum': minimum,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return Attributes as DeviceRecord | undefined;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        return undefined;
      }
      throw error;
    }
  }

  async blacklist(deviceKey: string, details: DeviceDetails): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { deviceKey },
        UpdateExpression:
          'SET #status = :blacklisted, blacklistedAt = :at, lastReason = :reason REMOVE blockedUntil, #ttl',
        ExpressionAttributeNames: { '#status': 'status', '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':blacklisted': 'blacklisted',
          ':at': details.at,
          ':reason': `blacklisted after repeated blocks (${details.reason})`,
        },
      }),
    );
  }

  async flagForReview(deviceKey: string, details: DeviceDetails): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { deviceKey },
        UpdateExpression:
          'SET pendingAdminReview = :yes, reviewFlaggedAt = :at, lastReason = :reason',
        ExpressionAttributeValues: {
          ':yes': true,
          ':at': details.at,
          ':reason': `admin review required after repeated blocks (${details.reason})`,
        },
      }),
    );
  }

  async clearFailedAttempts(deviceKey: string, at: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { deviceKey },
          UpdateExpression: 'SET failedAttempts = :zero, lastSeenAt = :at',
          ConditionExpression: 'attribute_exists(deviceKey)',
          ExpressionAttributeValues: { ':zero': 0, ':at': at },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) {
        throw error;
      }
    }
  }
}
