import * as path from 'node:path';
import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import { EndpointType } from 'aws-cdk-lib/aws-apigateway';
import type { RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { type ApiThrottling, LambdaProxyRestApi } from '../constructs/lambda-proxy-rest-api';
import { NodejsLambda } from '../constructs/nodejs-lambda';
import { SessionDatastore } from '../constructs/session-data-store';

const PROJECT_ROOT = path.join(__dirname, '..', '..', '..');
const HANDLER_ENTRY = path.join(PROJECT_ROOT, 'src', 'handlers', 'app.ts');
const WEB_BUILD_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'build-web.mjs');

export interface AmylaseSensorStackProps extends StackProps {
  readonly appName: string;
  readonly stageName: string;
  readonly throttling: ApiThrottling;
  readonly logRetention: RetentionDays;
  readonly sessionMinutes: number;
  readonly allowedUsernames: readonly string[];
  readonly fileRetentionDays: number;
}

/** Composes the data store, the app function (API + bundled web client) and its public REST API. */
export class AmylaseSensorStack extends Stack {
  constructor(scope: Construct, id: string, props: AmylaseSensorStackProps) {
    super(scope, id, props);

    const data = new SessionDatastore(this, 'Data', { fileRetentionDays: props.fileRetentionDays });

    const app = new NodejsLambda(this, 'AppFunction', {
      entry: HANDLER_ENTRY,
      description: 'Amylase Sensor web app and API',
      memorySize: 1024,
      timeout: Duration.seconds(29),
      logRetention: props.logRetention,
      environment: {
        ...data.environment,
        SESSION_MINUTES: String(props.sessionMinutes),
        ALLOWED_USERNAMES: props.allowedUsernames.join(','),
        FILE_RETENTION_DAYS: String(props.fileRetentionDays),
      },
      bundleAwsSdk: true,
      afterBundling: (_inputDir, outputDir) => [
        `node "${WEB_BUILD_SCRIPT}" "${path.join(outputDir, 'web')}"`,
      ],
    });
    data.grantAppAccess(app.lambdaFunction);

    const api = new LambdaProxyRestApi(this, 'Api', {
      handler: app.lambdaFunction,
      apiName: `${props.appName}-${props.stageName}-api`,
      description: 'Amylase Sensor web app and API',
      stageName: props.stageName,
      throttling: props.throttling,
      allowedMethods: ['GET', 'POST'],
      endpointType: EndpointType.EDGE,
    });
    data.allowBrowserUploadsFrom(api.origin);

    new CfnOutput(this, 'ApiUrl', {
      value: api.url,
      description: 'Public URL of the Amylase Sensor app',
    });
    new CfnOutput(this, 'UsersTableName', { value: data.usersTable.tableName });
    new CfnOutput(this, 'SessionsTableName', { value: data.sessionsTable.tableName });
    new CfnOutput(this, 'DevicesTableName', {
      value: data.devicesTable.tableName,
      description: 'Device block list - view, edit or delete items in the DynamoDB console',
    });
    new CfnOutput(this, 'BucketName', { value: data.bucket.bucketName });
  }
}
