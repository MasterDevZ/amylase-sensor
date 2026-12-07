import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { mockClient } from 'aws-sdk-client-mock';
import type { DeviceDetails } from '../../../src/security/device-access';
import { DynamoDbDeviceRepository } from '../../../src/storage/dynamodb-device-repository';
import {
  DynamoDbSessionRepository,
  DynamoDbUserRepository,
  setExpression,
} from '../../../src/storage/dynamodb-repositories';
import { storageKeys } from '../../../src/storage/object-storage';
import { S3ObjectStorage } from '../../../src/storage/s3-object-storage';

const s3 = mockClient(S3Client);
const documents = mockClient(DynamoDBDocumentClient);
const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));

beforeEach(() => {
  s3.reset();
  documents.reset();
});

describe('DynamoDB repositories', () => {
  const sessions = new DynamoDbSessionRepository(client, 'Sessions');
  const users = new DynamoDbUserRepository(client, 'Users');

  it('stores sessions under their UUID with a SESSION item type and strips it on read', async () => {
    documents.on(PutCommand).resolves({});
    documents
      .on(GetCommand)
      .resolvesOnce({ Item: { sessionId: 'abc', itemType: 'SESSION', username: 'researcher' } });

    await sessions.createSession({
      sessionId: 'abc',
      username: 'researcher',
      secretHash: 'hash',
      startedAt: '2026-11-02T10:00:00.000Z',
      expiresAt: '2026-11-02T11:00:00.000Z',
      status: 'active',
      timeZone: 'UTC',
      userAgent: 'Safari',
    });
    const found = await sessions.findSession('abc');

    expect(documents.commandCalls(PutCommand)[0]?.args[0].input).toMatchObject({
      TableName: 'Sessions',
      Item: { sessionId: 'abc', itemType: 'SESSION' },
      ConditionExpression: 'attribute_not_exists(sessionId)',
    });
    expect(found).toEqual({ sessionId: 'abc', username: 'researcher' });
    documents.on(GetCommand).resolves({});
    expect(await sessions.findSession('missing')).toBeUndefined();
  });

  it('updates only the given fields and stores photos as PHOTO#<id> items', async () => {
    documents.on(UpdateCommand).resolves({});
    documents.on(PutCommand).resolves({});

    await sessions.updateSession('abc', { status: 'finished', reportKey: undefined });
    await sessions.putPhoto({
      sessionId: 'abc',
      photoId: 'p1',
      kind: 'white',
      createdAt: '2026-11-02T10:01:00Z',
      file: { name: 'w.jpg', type: 'image/jpeg', size: 100, source: 'camera' },
      image: { width: 100, height: 100 },
      grid: { cols: 1, rows: 1, cells: [] },
      originalKey: 'sessions/abc/photos/p1/original.jpg',
      previewKey: 'sessions/abc/photos/p1/preview.jpg',
      uploaded: false,
      replaced: false,
    });
    await sessions.updatePhoto('abc', 'p1', { uploaded: true });

    expect(documents.commandCalls(UpdateCommand)[0]?.args[0].input).toMatchObject({
      Key: { sessionId: 'abc', itemType: 'SESSION' },
      UpdateExpression: 'SET #status = :status',
      ExpressionAttributeValues: { ':status': 'finished' },
    });
    expect(documents.commandCalls(PutCommand)[0]?.args[0].input.Item).toMatchObject({
      itemType: 'PHOTO#p1',
    });
    expect(documents.commandCalls(UpdateCommand)[1]?.args[0].input.Key).toEqual({
      sessionId: 'abc',
      itemType: 'PHOTO#p1',
    });
    expect(() => setExpression({ status: undefined })).toThrow('No changes');
  });

  it("pages through all of a session's photos and returns them oldest first", async () => {
    documents
      .on(QueryCommand)
      .resolvesOnce({
        Items: [{ photoId: 'b', createdAt: '2026-11-02T10:05:00Z', itemType: 'PHOTO#b' }],
        LastEvaluatedKey: { sessionId: 'abc' },
      })
      .resolvesOnce({
        Items: [{ photoId: 'a', createdAt: '2026-11-02T10:01:00Z', itemType: 'PHOTO#a' }],
      });

    const photos = await sessions.listPhotos('abc');

    expect(photos.map((photo) => photo.photoId)).toEqual(['a', 'b']);
    expect(documents.commandCalls(QueryCommand)).toHaveLength(2);
    expect(photos[0]).not.toHaveProperty('itemType');
  });

  it('counts login attempts atomically before verification and clears lockouts on success', async () => {
    documents.on(GetCommand).resolves({ Item: { username: 'researcher', passwordHash: 'x' } });
    documents
      .on(UpdateCommand)
      .resolvesOnce({ Attributes: { failedAttempts: 3 } })
      .resolves({});

    expect(await users.find('researcher')).toMatchObject({ username: 'researcher' });
    expect(await users.beginLoginAttempt('researcher', '2026-11-02T10:00:00.000Z', 5, 300)).toEqual(
      { allowed: true, retryAfterSeconds: 0, attemptCount: 3 },
    );
    await users.lock('researcher', '2026-11-02T10:15:00.000Z');
    await users.recordSuccessfulLogin('researcher', 'session-1', '2026-11-02T10:20:00.000Z');

    const updates = documents.commandCalls(UpdateCommand).map((call) => call.args[0].input);
    expect(updates[0]).toMatchObject({
      UpdateExpression: 'SET lastAttemptAt = :now ADD failedAttempts :one',
      ConditionExpression:
        'attribute_exists(username) AND (attribute_not_exists(lockedUntil) OR lockedUntil <= :now)',
    });
    expect(updates[1]?.ExpressionAttributeValues).toEqual({
      ':until': '2026-11-02T10:15:00.000Z',
    });
    expect(updates[2]?.ExpressionAttributeValues).toMatchObject({ ':session': 'session-1' });
  });

  it('handles delayed login attempts, passkey lookups, and passkey counter updates', async () => {
    documents
      .on(GetCommand)
      .resolvesOnce({
        Item: {
          username: 'researcher',
          failedAttempts: 6,
          lockedUntil: '2026-11-02T10:05:00.000Z',
          passkeys: [{ credentialId: 'c1', counter: 1 }],
        },
      })
      .resolvesOnce({
        Item: {
          username: 'researcher',
          failedAttempts: 6,
          lockedUntil: '2026-11-02T10:05:00.000Z',
          passkeys: [{ credentialId: 'c1', counter: 1 }],
        },
      })
      .resolvesOnce({ Item: { targetUsername: 'researcher' } })
      .resolvesOnce({
        Item: { username: 'researcher', passkeys: [{ credentialId: 'c1', counter: 1 }] },
      })
      .resolvesOnce({
        Item: { username: 'researcher', passkeys: [{ credentialId: 'c1', counter: 1 }] },
      })
      .resolvesOnce({ Item: undefined })
      .resolvesOnce({ Item: { username: 'researcher', passkeys: [] } })
      .resolvesOnce({ Item: undefined })
      .resolvesOnce({ Item: { username: 'researcher', failedAttempts: 0 } });
    documents
      .on(UpdateCommand)
      .rejectsOnce(new ConditionalCheckFailedException({ message: 'locked', $metadata: {} }))
      .resolvesOnce({})
      .resolvesOnce({})
      .resolvesOnce({})
      .rejectsOnce(new Error('ddb-down'));

    const delayed = await users.beginLoginAttempt('researcher', '2026-11-02T10:00:00.000Z', 5, 300);
    expect(delayed.allowed).toBe(false);
    expect(delayed.retryAfterSeconds).toBe(300);

    expect((await users.findByCredentialId('c1'))?.username).toBe('researcher');
    await users.addPasskey('researcher', {
      credentialId: 'c2',
      publicKeySpki: 'spki',
      algorithm: -7,
      counter: 0,
      createdAt: '2026-11-02T10:00:00.000Z',
    });
    await users.updatePasskeyCounter('researcher', 'c1', 2);
    await users.updatePasskeyCounter('missing', 'c1', 2);
    await users.updatePasskeyCounter('researcher', 'nope', 2);
    expect(await users.findByCredentialId('missing')).toBeUndefined();

    await expect(
      users.beginLoginAttempt('researcher', '2026-11-02T10:00:00.000Z', 5, 300),
    ).rejects.toThrow('ddb-down');
  });
});

describe('DynamoDbDeviceRepository', () => {
  const devices = new DynamoDbDeviceRepository(client, 'Devices');
  const details: DeviceDetails = {
    ipAddress: '203.0.113.10',
    deviceType: 'iPhone - Safari',
    userAgent: 'Safari',
    location: 'IN',
    username: 'researcher',
    reason: 'failed sign-in',
    at: '2026-11-02T10:00:00.000Z',
  };
  const conditionFailed = (): ConditionalCheckFailedException =>
    new ConditionalCheckFailedException({ message: 'no', $metadata: {} });

  it('reads device keys, retries UnprocessedKeys, and fails closed if throttling persists', async () => {
    documents
      .on(BatchGetCommand)
      .resolvesOnce({
        Responses: { Devices: [{ deviceKey: 'ip#203.0.113.10', status: 'blacklisted' }] },
        UnprocessedKeys: { Devices: { Keys: [{ deviceKey: 'device#a' }] } },
      })
      .resolvesOnce({
        Responses: { Devices: [{ deviceKey: 'device#a', status: 'watch' }] },
      });

    expect(await devices.findMany([])).toEqual([]);
    expect(await devices.findMany(['device#a', 'ip#203.0.113.10'])).toEqual([
      { deviceKey: 'ip#203.0.113.10', status: 'blacklisted' },
      { deviceKey: 'device#a', status: 'watch' },
    ]);
    expect(documents.commandCalls(BatchGetCommand)).toHaveLength(2);

    documents.on(BatchGetCommand).resolves({
      Responses: { Devices: [] },
      UnprocessedKeys: { Devices: { Keys: [{ deviceKey: 'device#a' }] } },
    });
    await expect(devices.findMany(['device#a'])).rejects.toThrow('UnprocessedKeys');
  });

  it('counts strikes atomically and keeps who, where and which device for administrators', async () => {
    documents
      .on(UpdateCommand)
      .resolvesOnce({ Attributes: { deviceKey: 'device#a', failedAttempts: 2 } })
      .resolvesOnce({});

    expect(await devices.recordStrike('device#a', 'failedAttempts', details)).toEqual({
      deviceKey: 'device#a',
      failedAttempts: 2,
    });
    expect(
      await devices.recordStrike('ip#203.0.113.10', 'maliciousUploads', {
        ...details,
        username: '',
      }),
    ).toEqual({ deviceKey: 'ip#203.0.113.10' });

    const [named, anonymous] = documents
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input);
    expect(named).toMatchObject({
      TableName: 'Devices',
      Key: { deviceKey: 'device#a' },
      ExpressionAttributeNames: { '#kind': 'failedAttempts', '#location': 'location' },
      ReturnValues: 'ALL_NEW',
    });
    expect(named?.UpdateExpression).toContain('ADD #kind :one, ipAddresses :ips, usernames :users');
    expect(named?.UpdateExpression).toContain('lastUsername = :user');
    expect(named?.ExpressionAttributeValues).toMatchObject({
      ':ips': new Set(['203.0.113.10']),
      ':users': new Set(['researcher']),
      ':type': 'iPhone - Safari',
      ':loc': 'IN',
    });
    expect(anonymous?.UpdateExpression).not.toContain('usernames');
    expect(anonymous?.ExpressionAttributeValues).not.toHaveProperty(':user');
  });

  it('blocks only while the strikes are still there, never downgrading allowed or blacklisted devices', async () => {
    documents
      .on(UpdateCommand)
      .resolvesOnce({ Attributes: { deviceKey: 'device#a', blockCount: 1 } })
      .rejectsOnce(conditionFailed())
      .rejectsOnce(new Error('throttled'));

    expect(
      await devices.block('device#a', 'failedAttempts', 6, '2026-11-02T10:10:00.000Z', details),
    ).toEqual({ deviceKey: 'device#a', blockCount: 1 });
    expect(
      await devices.block('device#a', 'failedAttempts', 6, '2026-11-02T10:10:00.000Z', details),
    ).toBeUndefined();
    await expect(
      devices.block('device#a', 'failedAttempts', 6, '2026-11-02T10:10:00.000Z', details),
    ).rejects.toThrow('throttled');
    expect(documents.commandCalls(UpdateCommand)[0]?.args[0].input).toMatchObject({
      ConditionExpression: '#kind >= :minimum AND #status <> :allowed AND #status <> :blacklisted',
      UpdateExpression:
        'SET #status = :blocked, blockedUntil = :until, lastBlockedAt = :at, lastReason = :reason, #kind = :zero ADD blockCount :one',
      ExpressionAttributeValues: expect.objectContaining({ ':minimum': 6 }) as unknown,
    });
  });

  it('blacklists permanently and resets failed sign-ins only for known devices', async () => {
    documents
      .on(UpdateCommand)
      .resolvesOnce({})
      .resolvesOnce({})
      .rejectsOnce(conditionFailed())
      .rejectsOnce(new Error('throttled'));

    await devices.blacklist('device#a', details);
    await devices.clearFailedAttempts('device#a', '2026-11-02T10:20:00.000Z');
    await devices.clearFailedAttempts('device#new', '2026-11-02T10:20:00.000Z');
    await expect(
      devices.clearFailedAttempts('device#a', '2026-11-02T10:20:00.000Z'),
    ).rejects.toThrow('throttled');

    const [blacklist, clear] = documents
      .commandCalls(UpdateCommand)
      .map((call) => call.args[0].input);
    expect(blacklist).toMatchObject({
      UpdateExpression:
        'SET #status = :blacklisted, blacklistedAt = :at, lastReason = :reason REMOVE blockedUntil, #ttl',
      ExpressionAttributeValues: {
        ':blacklisted': 'blacklisted',
        ':at': '2026-11-02T10:00:00.000Z',
        ':reason': 'blacklisted after repeated blocks (failed sign-in)',
      },
    });
    expect(clear).toMatchObject({
      UpdateExpression: 'SET failedAttempts = :zero, lastSeenAt = :at',
      ConditionExpression: 'attribute_exists(deviceKey)',
    });
  });
});

describe('S3ObjectStorage', () => {
  const signingClient = new S3Client({
    region: 'us-east-1',
    credentials: {
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const storage = new S3ObjectStorage(signingClient, 'photos-bucket');

  it('creates short-lived upload links that bind the content type and carry no checksum', async () => {
    const url = new URL(
      await storage.createUploadUrl('sessions/s/photos/p/original.jpg', 'image/jpeg', 600),
    );

    expect(url.hostname).toBe('photos-bucket.s3.us-east-1.amazonaws.com');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    expect(url.search.toLowerCase()).not.toContain('checksum');
  });

  it('binds the exact upload size into the link when it is known', async () => {
    const sized = new URL(
      await storage.createUploadUrl('sessions/s/photos/p/original.jpg', 'image/jpeg', 600, 1234),
    );
    const unsized = new URL(
      await storage.createUploadUrl('sessions/s/photos/p/preview.jpg', 'image/jpeg', 600),
    );

    expect(sized.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
    expect(unsized.searchParams.get('X-Amz-SignedHeaders')).not.toContain('content-length');
  });

  it('creates download links with a safe attachment file name', async () => {
    const url = new URL(
      await storage.createDownloadUrl(
        'sessions/s/report.pdf',
        'my "report".pdf',
        'application/pdf',
        900,
      ),
    );

    expect(url.searchParams.get('response-content-disposition')).toBe(
      'attachment; filename="my__report_.pdf"',
    );
    expect(url.searchParams.get('response-content-type')).toBe('application/pdf');
  });

  it('reads, writes and checks objects, treating missing keys as undefined', async () => {
    s3.on(PutObjectCommand).resolves({});
    s3.on(GetObjectCommand).resolvesOnce({
      Body: {
        transformToByteArray: () => Promise.resolve(new TextEncoder().encode('pdf')),
      } as never,
    });
    s3.on(HeadObjectCommand).resolvesOnce({ ContentLength: 42 });
    const missing = new S3ServiceException({
      name: 'NotFound',
      $fault: 'client',
      $metadata: { httpStatusCode: 404 },
    });

    await storage.putObject('k', 'pdf', 'text/plain');
    expect(Buffer.from((await storage.getObject('k')) ?? []).toString()).toBe('pdf');
    expect(await storage.headObject('k')).toEqual({ size: 42 });

    s3.on(GetObjectCommand).rejects(missing);
    s3.on(HeadObjectCommand).rejects(missing);
    expect(await storage.getObject('missing')).toBeUndefined();
    expect(await storage.headObject('missing')).toBeUndefined();

    expect(s3.commandCalls(PutObjectCommand)[0]?.args[0].input).toMatchObject({
      Bucket: 'photos-bucket',
      Key: 'k',
      ContentType: 'text/plain',
    });

    s3.on(HeadObjectCommand).rejects(new Error('throttled'));
    s3.on(GetObjectCommand).rejects(new Error('throttled'));
    await expect(storage.headObject('k')).rejects.toThrow('throttled');
    await expect(storage.getObject('k')).rejects.toThrow('throttled');
  });

  it('keeps every object of a session under sessions/<uuid>/ and deletes staging objects', async () => {
    s3.on(DeleteObjectCommand).resolves({});
    expect(storageKeys.original('s', 'p', 'image/heic')).toBe('sessions/s/photos/p/original.heic');
    expect(storageKeys.verifiedOriginal('s', 'p', 'image/png')).toBe(
      'sessions/s/verified/p/original.png',
    );
    expect(storageKeys.verifiedPreview('s', 'p')).toBe('sessions/s/verified/p/preview.jpg');
    expect(storageKeys.snapshot('s')).toBe('sessions/s/session.json');
    expect(storageKeys.quarantine('s', 'p', 'original.jpg')).toBe('quarantine/s/p/original.jpg');
    await storage.deleteObject('sessions/s/photos/p/original.jpg');
    expect(s3.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it('moves objects into quarantine by copying, then deleting the original', async () => {
    s3.on(CopyObjectCommand).resolves({});
    s3.on(DeleteObjectCommand).resolves({});

    await storage.moveObject(
      'sessions/s/photos/p/original file.jpg',
      'quarantine/s/p/original.jpg',
    );

    expect(s3.commandCalls(CopyObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'photos-bucket',
      Key: 'quarantine/s/p/original.jpg',
      CopySource: 'photos-bucket/sessions/s/photos/p/original%20file.jpg',
    });
    expect(s3.commandCalls(DeleteObjectCommand)[0]?.args[0].input).toEqual({
      Bucket: 'photos-bucket',
      Key: 'sessions/s/photos/p/original file.jpg',
    });
  });
});
