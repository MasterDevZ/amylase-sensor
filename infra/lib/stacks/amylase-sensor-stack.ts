import * as path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { EndpointType } from 'aws-cdk-lib/aws-apigateway';
import { Certificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  Function as CloudFrontFunction,
  FunctionCode,
  FunctionEventType,
  OriginRequestCookieBehavior,
  OriginRequestHeaderBehavior,
  OriginRequestPolicy,
  OriginRequestQueryStringBehavior,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { RestApiOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { CustomDomainConfig } from '../config/app-config';
import { ApiWaf } from '../constructs/api-waf';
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
  readonly reservedConcurrentExecutions?: number;
  readonly apiEndpointType?: 'EDGE' | 'REGIONAL';
  readonly enableCloudFront?: boolean;
  readonly customDomain?: CustomDomainConfig;
}

/** Composes the data store, Lambda app, WAF, API Gateway, and optional CloudFront/custom domain. */
export class AmylaseSensorStack extends Stack {
  constructor(scope: Construct, id: string, props: AmylaseSensorStackProps) {
    super(scope, id, props);

    const data = new SessionDatastore(this, 'Data', { fileRetentionDays: props.fileRetentionDays });
    const signingSecret = new Secret(this, 'SigningSecret', {
      description: 'HMAC signing secret for Amylase Sensor device cookies and WebAuthn challenges',
      removalPolicy: RemovalPolicy.RETAIN,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    const originVerifySecret = new Secret(this, 'OriginVerifySecret', {
      description: 'Shared header secret authenticating CloudFront origin requests to API Gateway',
      removalPolicy: RemovalPolicy.RETAIN,
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });

    const useCloudFront = props.enableCloudFront ?? true;
    const publicOrigin =
      props.customDomain !== undefined ? `https://${props.customDomain.domainName}` : undefined;

    const app = new NodejsLambda(this, 'AppFunction', {
      entry: HANDLER_ENTRY,
      description: 'Amylase Sensor web app and API',
      memorySize: 1024,
      timeout: Duration.seconds(29),
      logRetention: props.logRetention,
      ...(props.reservedConcurrentExecutions === undefined
        ? {}
        : { reservedConcurrentExecutions: props.reservedConcurrentExecutions }),
      environment: {
        ...data.environment,
        SESSION_MINUTES: String(props.sessionMinutes),
        ALLOWED_USERNAMES: props.allowedUsernames.join(','),
        FILE_RETENTION_DAYS: String(props.fileRetentionDays),
        SIGNING_SECRET_ARN: signingSecret.secretArn,
        ...(useCloudFront
          ? {
              APP_BASE_PATH: '/',
              ORIGIN_VERIFY_SECRET_ARN: originVerifySecret.secretArn,
            }
          : {}),
        ...(publicOrigin === undefined ? {} : { PUBLIC_ORIGIN: publicOrigin }),
      },
      bundleAwsSdk: true,
      afterBundling: (_inputDir, outputDir) => [
        `node "${WEB_BUILD_SCRIPT}" "${path.join(outputDir, 'web')}"`,
      ],
    });
    signingSecret.grantRead(app.lambdaFunction);
    originVerifySecret.grantRead(app.lambdaFunction);
    data.grantAppAccess(app.lambdaFunction);

    const api = new LambdaProxyRestApi(this, 'Api', {
      handler: app.lambdaFunction,
      apiName: `${props.appName}-${props.stageName}-api`,
      description: 'Amylase Sensor web app and API',
      stageName: props.stageName,
      throttling: props.throttling,
      accessLogRetention: props.logRetention,
      allowedMethods: ['GET', 'POST'],
      endpointType:
        props.apiEndpointType === 'REGIONAL' ? EndpointType.REGIONAL : EndpointType.EDGE,
    });

    new ApiWaf(this, 'Waf', {
      name: `${props.appName}-${props.stageName}-waf`,
      stageArn: api.stageArn,
    });

    let appUrl = api.url;
    const corsOrigins = [api.origin];

    if (useCloudFront) {
      const hostHeaderFn = new CloudFrontFunction(this, 'HostHeaderFunction', {
        code: FunctionCode.fromInline(
          "function handler(event){var h=event.request.headers;var v=h.host&&h.host.value?h.host.value:event.context.distributionDomainName;h['x-public-host']={value:v};return event.request;}",
        ),
      });

      const originRequestPolicy = new OriginRequestPolicy(this, 'OriginRequestPolicy', {
        cookieBehavior: OriginRequestCookieBehavior.all(),
        queryStringBehavior: OriginRequestQueryStringBehavior.all(),
        headerBehavior: OriginRequestHeaderBehavior.allowList(
          'Origin',
          'X-Requested-With',
          'CloudFront-Viewer-Country',
          'X-Public-Host',
        ),
      });

      const domainProps =
        props.customDomain === undefined
          ? {}
          : {
              domainNames: [props.customDomain.domainName],
              certificate: Certificate.fromCertificateArn(
                this,
                'SiteCertificate',
                props.customDomain.certificateArn,
              ),
            };

      const distribution = new Distribution(this, 'Distribution', {
        defaultBehavior: {
          origin: new RestApiOrigin(api.restApi, {
            customHeaders: { 'x-origin-verify': originVerifySecret.secretValue.unsafeUnwrap() },
          }),
          allowedMethods: AllowedMethods.ALLOW_ALL,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: CachePolicy.CACHING_DISABLED,
          originRequestPolicy,
          functionAssociations: [
            { function: hostHeaderFn, eventType: FunctionEventType.VIEWER_REQUEST },
          ],
        },
        ...domainProps,
      });

      if (props.customDomain !== undefined) {
        const zone = HostedZone.fromHostedZoneAttributes(this, 'HostedZone', {
          hostedZoneId: props.customDomain.hostedZoneId,
          zoneName: props.customDomain.hostedZoneName,
        });
        new ARecord(this, 'AliasRecord', {
          zone,
          recordName: props.customDomain.domainName,
          target: RecordTarget.fromAlias(new CloudFrontTarget(distribution)),
        });
        appUrl = `https://${props.customDomain.domainName}/`;
        corsOrigins.push(`https://${props.customDomain.domainName}`);
      } else {
        appUrl = `https://${distribution.distributionDomainName}/`;
        corsOrigins.push('https://*.cloudfront.net');
      }
    }

    data.allowBrowserUploadsFrom(corsOrigins);

    new CfnOutput(this, 'ApiUrl', {
      value: appUrl,
      description: 'Public URL of the Amylase Sensor app',
    });
    new CfnOutput(this, 'UsersTableName', { value: data.usersTable.tableName });
    new CfnOutput(this, 'SessionsTableName', { value: data.sessionsTable.tableName });
    new CfnOutput(this, 'DevicesTableName', {
      value: data.devicesTable.tableName,
      description: 'Device block list - view, edit or delete items in the DynamoDB console',
    });
    new CfnOutput(this, 'BucketName', { value: data.bucket.bucketName });
    new CfnOutput(this, 'SigningSecretArn', {
      value: signingSecret.secretArn,
      description: 'Secrets Manager ARN holding the app signing and TOTP encryption key',
    });
  }
}
