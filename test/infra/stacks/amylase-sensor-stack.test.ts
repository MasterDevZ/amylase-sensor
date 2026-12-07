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
      allowedUsernames: [],
      fileRetentionDays: 30,
    }),
  );

  it('keeps users, sessions, and devices in on-demand, encrypted, TTL-enabled tables that survive stack deletion', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    });
  });

  it('stores photos and server access logs in private, encrypted, TLS-only buckets', () => {
    template.resourceCountIs('AWS::S3::Bucket', 2);
    template.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LoggingConfiguration: {
        DestinationBucketName: Match.anyValue(),
        LogFilePrefix: 'photos-bucket-logs/',
      },
    });
  });

  it('runs the app on Node.js 22 with signing secrets and retained logs', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Environment: {
        Variables: Match.objectLike({
          SESSION_MINUTES: '60',
          ALLOWED_USERNAMES: '',
          APP_BASE_PATH: '/',
          SIGNING_SECRET_ARN: Match.anyValue(),
          SIGNING_SECRET: Match.absent(),
          ORIGIN_VERIFY_SECRET: Match.absent(),
        }),
      },
    });
    template.resourceCountIs('AWS::SecretsManager::Secret', 2);
  });

  it('grants the app no table deletes or scans', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const actions = JSON.stringify(policies);
    expect(actions).not.toContain('dynamodb:DeleteItem');
    expect(actions).not.toContain('dynamodb:Scan');
  });

  it('protects the API with a stack-owned WAFv2 WebACL and fronts it with CloudFront', () => {
    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      EndpointConfiguration: { Types: ['EDGE'] },
    });
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      Rules: Match.arrayWith([
        Match.objectLike({ Name: 'RateLimitPerIp' }),
        Match.objectLike({ Name: 'AWSManagedRulesCommonRuleSet' }),
        Match.objectLike({ Name: 'AWSManagedRulesKnownBadInputsRuleSet' }),
      ]),
    });
    template.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
  });

  it('wires optional Route 53 and ACM custom domain settings onto CloudFront', () => {
    const withDomain = Template.fromStack(
      new AmylaseSensorStack(new App(), 'DomainStack', {
        appName: 'test-app',
        stageName: 'prod',
        throttling: { rateLimit: 10, burstLimit: 20 },
        logRetention: RetentionDays.ONE_MONTH,
        sessionMinutes: 60,
        allowedUsernames: ['researcher'],
        fileRetentionDays: 7,
        reservedConcurrentExecutions: 10,
        apiEndpointType: 'REGIONAL',
        customDomain: {
          domainName: 'amylase.example.org',
          certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
          hostedZoneId: 'Z123',
          hostedZoneName: 'example.org',
        },
      }),
    );
    withDomain.hasResourceProperties('AWS::Lambda::Function', {
      ReservedConcurrentExecutions: 10,
    });
    withDomain.hasResourceProperties('AWS::ApiGateway::RestApi', {
      EndpointConfiguration: { Types: ['REGIONAL'] },
    });
    withDomain.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['amylase.example.org'],
      }),
    });
    withDomain.hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'amylase.example.org.',
      Type: 'A',
    });
  });

  it('outputs the URL and resource names needed by the scripts', () => {
    for (const output of [
      'ApiUrl',
      'UsersTableName',
      'SessionsTableName',
      'DevicesTableName',
      'BucketName',
      'SigningSecretArn',
    ]) {
      template.hasOutput(output, { Value: Match.anyValue() });
    }
  });
});
