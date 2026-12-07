#!/usr/bin/env node
import { App } from 'aws-cdk-lib';
import { loadAppConfig } from '../lib/config/app-config';
import { AmylaseSensorStack } from '../lib/stacks/amylase-sensor-stack';

const config = loadAppConfig(process.env);

// STACK_NAME deploys a separate copy, e.g. to rehearse a redeploy without touching the live app.
new AmylaseSensorStack(new App(), process.env.STACK_NAME ?? 'AmylaseSensorStack', {
  env: config.env,
  description:
    'Amylase Sensor - smartphone colorimetric amylase measurements (CloudFront + WAF + API Gateway + Lambda + DynamoDB + S3)',
  tags: config.tags,
  appName: config.appName,
  stageName: config.stageName,
  throttling: config.throttling,
  logRetention: config.logRetention,
  sessionMinutes: config.sessionMinutes,
  allowedUsernames: config.allowedUsernames,
  fileRetentionDays: config.fileRetentionDays,
  ...(config.reservedConcurrentExecutions === undefined
    ? {}
    : { reservedConcurrentExecutions: config.reservedConcurrentExecutions }),
  ...(config.apiEndpointType === undefined ? {} : { apiEndpointType: config.apiEndpointType }),
  enableCloudFront: config.enableCloudFront,
  ...(config.customDomain === undefined ? {} : { customDomain: config.customDomain }),
});
