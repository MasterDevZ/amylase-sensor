import type { Environment } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { ApiThrottling } from '../constructs/lambda-proxy-rest-api';

/** Deployment settings for the Amylase Sensor app, resolved once at synth time. */
export interface AppConfig {
  readonly appName: string;
  readonly env: Environment;
  readonly stageName: string;
  readonly throttling: ApiThrottling;
  readonly logRetention: RetentionDays;
  readonly sessionMinutes: number;
  /** The only usernames allowed to sign in. */
  readonly allowedUsernames: readonly string[];
  /** Photos, previews and reports are deleted from S3 this many days after upload. */
  readonly fileRetentionDays: number;
  readonly tags: Readonly<Record<string, string>>;
}

export const loadAppConfig = (environment: NodeJS.ProcessEnv): AppConfig => ({
  appName: 'amylase-sensor',
  env: { account: environment.CDK_DEFAULT_ACCOUNT, region: 'us-east-1' },
  stageName: 'prod',
  throttling: { rateLimit: 10, burstLimit: 20 },
  logRetention: RetentionDays.ONE_MONTH,
  sessionMinutes: 60,
  allowedUsernames: ['aakriti', 'smoketesting'],
  fileRetentionDays: 7,
  tags: { project: 'amylase-sensor', 'managed-by': 'aws-cdk' },
});
