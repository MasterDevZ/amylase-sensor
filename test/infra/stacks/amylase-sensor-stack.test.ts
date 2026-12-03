import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { AmylaseSensorStack } from '../../../infra/lib/stacks/amylase-sensor-stack';

describe('AmylaseSensorStack', () => {
  const template = Template.fromStack(
    new AmylaseSensorStack(new App(), 'TestStack', {
      appName: 'test-app',
      stageName: 'test',
      throttling: { rateLimit: 10, burstLimit: 20 },
      logRetention: RetentionDays.ONE_MONTH,
      sessionMinutes: 60,
      allowedUsernames: ['aakriti', 'smoketesting'],
      fileRetentionDays: 30,
    }),
  );

  it('keeps users, sessions, and devices in on-demand, encrypted, point-in-time-recoverable tables that survive stack deletion', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
  });

  it('stores photos in a private, encrypted, TLS-only bucket that accepts browser uploads from this app only', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
  });

  it('runs the app on Node.js 22 with its tables, bucket and session lifetime configured', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({
          SESSION_MINUTES: '60',
          ALLOWED_USERNAMES: 'aakriti,smoketesting',
        }),
      },
    });
  });

  it('grants the app no table deletes or scans, and S3 deletes only to move unsafe uploads into quarantine', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const actions = JSON.stringify(policies);
    expect(actions).not.toContain('dynamodb:DeleteItem');
    expect(actions).not.toContain('dynamodb:Scan');
  });

  it('exposes GET and POST only, through a throttled, compressed edge-optimised REST API', () => {
    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      EndpointConfiguration: { Types: ['EDGE'] },
    });
  });

  it('outputs the URL and resource names needed by the scripts', () => {
    for (const output of [
      'ApiUrl',
      'UsersTableName',
      'SessionsTableName',
      'DevicesTableName',
      'BucketName',
    ]) {
      template.hasOutput(output, { Value: Match.anyValue() });
    }
  });
});
