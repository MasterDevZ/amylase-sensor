import type { Environment } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { ApiThrottling } from '../constructs/lambda-proxy-rest-api';

export interface CustomDomainConfig {
  readonly domainName: string;
  readonly certificateArn: string;
  readonly hostedZoneId: string;
  readonly hostedZoneName: string;
}

/** Deployment settings for the Amylase Sensor app, resolved once at synth time. */
export interface AppConfig {
  readonly appName: string;
  readonly env: Environment;
  readonly stageName: string;
  readonly throttling: ApiThrottling;
  readonly logRetention: RetentionDays;
  readonly sessionMinutes: number;
  /** Optional deploy-time allow-list; never publish real usernames in source control. */
  readonly allowedUsernames: readonly string[];
  /** Photos, previews and reports are deleted from S3 this many days after upload. */
  readonly fileRetentionDays: number;
  /** Optional Lambda reserved concurrency (requires account unreserved quota >= 10). */
  readonly reservedConcurrentExecutions?: number;
  readonly apiEndpointType?: 'EDGE' | 'REGIONAL';
  readonly enableCloudFront: boolean;
  readonly customDomain?: CustomDomainConfig;
  readonly tags: Readonly<Record<string, string>>;
}

const resolveRegion = (environment: NodeJS.ProcessEnv): string =>
  [environment.CDK_DEFAULT_REGION, environment.AWS_REGION, environment.AWS_DEFAULT_REGION].find(
    (value): value is string => value !== undefined && value !== '',
  ) ?? 'us-east-1';

const optionalEnv = (environment: NodeJS.ProcessEnv, key: string): string | undefined => {
  const value = environment[key]?.trim();
  return value === undefined || value === '' ? undefined : value;
};

const parseAllowedUsernames = (environment: NodeJS.ProcessEnv): readonly string[] => {
  const raw = optionalEnv(environment, 'ALLOWED_USERNAMES');
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== '');
};

const parseCustomDomain = (environment: NodeJS.ProcessEnv): CustomDomainConfig | undefined => {
  const domainName = optionalEnv(environment, 'CUSTOM_DOMAIN_NAME');
  const certificateArn = optionalEnv(environment, 'ACM_CERTIFICATE_ARN');
  const hostedZoneId = optionalEnv(environment, 'HOSTED_ZONE_ID');
  const hostedZoneName = optionalEnv(environment, 'HOSTED_ZONE_NAME');
  if (
    domainName === undefined ||
    certificateArn === undefined ||
    hostedZoneId === undefined ||
    hostedZoneName === undefined
  ) {
    return undefined;
  }
  return { domainName, certificateArn, hostedZoneId, hostedZoneName };
};

const parsePositiveInt = (environment: NodeJS.ProcessEnv, key: string): number | undefined => {
  const raw = optionalEnv(environment, key);
  if (raw === undefined) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
};

export const loadAppConfig = (environment: NodeJS.ProcessEnv): AppConfig => {
  const customDomain = parseCustomDomain(environment);
  const reservedConcurrentExecutions = parsePositiveInt(
    environment,
    'RESERVED_CONCURRENT_EXECUTIONS',
  );
  const apiEndpointType =
    optionalEnv(environment, 'API_ENDPOINT_TYPE') === 'REGIONAL' ? 'REGIONAL' : undefined;
  return {
    appName: 'amylase-sensor',
    env: { account: environment.CDK_DEFAULT_ACCOUNT, region: resolveRegion(environment) },
    stageName: 'prod',
    throttling: { rateLimit: 10, burstLimit: 20 },
    logRetention: RetentionDays.ONE_MONTH,
    sessionMinutes: 60,
    allowedUsernames: parseAllowedUsernames(environment),
    fileRetentionDays: 7,
    ...(reservedConcurrentExecutions === undefined ? {} : { reservedConcurrentExecutions }),
    ...(apiEndpointType === undefined ? {} : { apiEndpointType }),
    enableCloudFront: environment.DISABLE_CLOUDFRONT !== '1',
    ...(customDomain === undefined ? {} : { customDomain }),
    tags: { project: 'amylase-sensor', 'managed-by': 'aws-cdk' },
  };
};
