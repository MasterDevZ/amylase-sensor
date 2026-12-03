import * as path from 'node:path';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { pendingDilutionModel } from '../analysis/dilution';
import { AuthService } from '../auth/auth-service';
import { ScryptPasswordHasher } from '../auth/password-hasher';
import { createProxyHandler } from '../http/api-gateway';
import { JsonPostGuard } from '../http/request-guards';
import { Router } from '../http/router';
import { randomIds, systemClock } from '../platform/runtime';
import { buildReferenceCurves, type ReferenceCurve } from '../reference/reference-curves';
import { PdfSessionReportBuilder } from '../report/session-report';
import { Authenticated } from '../routes/authenticated';
import { LoginRoute } from '../routes/login-route';
import { NotFoundRoute } from '../routes/not-found-route';
import { BlockedPage, PageRoute, type PageName } from '../routes/page-routes';
import {
  CompleteUploadRoute,
  FinishSessionRoute,
  LogoutRoute,
  PreviousReportRoute,
  RecordPhotoRoute,
  SessionStateRoute,
} from '../routes/session-routes';
import { FileAssetSource, StaticAssetsRoute } from '../routes/static-assets-route';
import { DeviceAccessService } from '../security/device-access';
import { DeviceGuard } from '../security/device-guard';
import { consoleSecurityLog } from '../security/security-log';
import { SessionService } from '../sessions/session-service';
import { DynamoDbDeviceRepository } from '../storage/dynamodb-device-repository';
import {
  DynamoDbSessionRepository,
  DynamoDbUserRepository,
} from '../storage/dynamodb-repositories';
import { S3ObjectStorage } from '../storage/s3-object-storage';
import { readEnvironment } from './environment';

// Composition root: the only module that knows the concrete implementations.
const env = readEnvironment(process.env);
const documents = DynamoDBDocumentClient.from(new DynamoDBClient({ region: env.region }), {
  marshallOptions: { removeUndefinedValues: true },
});
// Browsers cannot add the SDK's default checksum headers to presigned uploads.
const s3 = new S3Client({
  region: env.region,
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

const sessions = new DynamoDbSessionRepository(documents, env.sessionsTable);
const auth = new AuthService(
  new DynamoDbUserRepository(documents, env.usersTable),
  sessions,
  new ScryptPasswordHasher(),
  systemClock,
  randomIds,
  {
    sessionMinutes: env.sessionMinutes,
    maxFailedAttempts: 5,
    lockMinutes: 15,
    allowedUsernames: env.allowedUsernames,
  },
);

let curves: readonly ReferenceCurve[] | undefined;
const sessionService = new SessionService(
  sessions,
  new S3ObjectStorage(s3, env.bucketName),
  new PdfSessionReportBuilder(() => (curves ??= buildReferenceCurves())),
  systemClock,
  randomIds,
  { fileRetentionDays: env.fileRetentionDays, dilutionModel: pendingDilutionModel },
);

const devices = new DeviceAccessService(
  new DynamoDbDeviceRepository(documents, env.devicesTable),
  systemClock,
  consoleSecurityLog,
);

const assets = new FileAssetSource(path.join(__dirname, 'web'));
const bucketHosts = [
  `${env.bucketName}.s3.${env.region}.amazonaws.com`,
  `${env.bucketName}.s3.amazonaws.com`,
];
const page = (name: PageName) => new PageRoute(name, assets, auth, bucketHosts);
const signedIn = (inner: ConstructorParameters<typeof Authenticated>[1]) =>
  new Authenticated(auth, inner);

const router = new Router(
  [
    { method: 'GET', path: '/', handler: page('login') },
    { method: 'GET', path: '/experiment', handler: page('experiment') },
    { method: 'GET', path: '/assets/:name', handler: new StaticAssetsRoute(assets) },
    {
      method: 'POST',
      path: '/api/login',
      handler: new LoginRoute(auth, devices, consoleSecurityLog),
    },
    {
      method: 'POST',
      path: '/api/logout',
      handler: signedIn(new LogoutRoute(sessionService, consoleSecurityLog)),
    },
    {
      method: 'GET',
      path: '/api/session',
      handler: signedIn(new SessionStateRoute(sessionService)),
    },
    {
      method: 'POST',
      path: '/api/session/photos',
      handler: signedIn(new RecordPhotoRoute(sessionService)),
    },
    {
      method: 'POST',
      path: '/api/session/photos/:photoId/complete',
      handler: signedIn(new CompleteUploadRoute(sessionService, devices, consoleSecurityLog)),
    },
    {
      method: 'POST',
      path: '/api/session/finish',
      handler: signedIn(new FinishSessionRoute(sessionService)),
    },
    {
      method: 'POST',
      path: '/api/session/previous-report',
      handler: signedIn(new PreviousReportRoute(sessionService)),
    },
  ],
  new NotFoundRoute(),
);

export const handler = createProxyHandler(
  new DeviceGuard(
    new JsonPostGuard(router),
    devices,
    new BlockedPage(assets, bucketHosts),
    consoleSecurityLog,
  ),
);
