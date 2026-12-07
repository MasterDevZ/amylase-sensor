import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { loadAppConfig } from '../../../infra/lib/config/app-config';

describe('loadAppConfig', () => {
  it('targets us-east-1 by default and honours CDK_DEFAULT_REGION or AWS_REGION', () => {
    expect(loadAppConfig({ CDK_DEFAULT_ACCOUNT: '123456789012' }).env).toEqual({
      account: '123456789012',
      region: 'us-east-1',
    });
    expect(
      loadAppConfig({
        CDK_DEFAULT_ACCOUNT: '123456789012',
        CDK_DEFAULT_REGION: 'ap-southeast-2',
        AWS_REGION: 'eu-west-1',
      }).env,
    ).toEqual({
      account: '123456789012',
      region: 'ap-southeast-2',
    });
    expect(
      loadAppConfig({
        CDK_DEFAULT_ACCOUNT: '123456789012',
        CDK_DEFAULT_REGION: '',
        AWS_REGION: 'ap-southeast-2',
      }).env,
    ).toEqual({
      account: '123456789012',
      region: 'ap-southeast-2',
    });
  });

  it('publishes no usernames by default and reads optional allow-list and custom domain from env', () => {
    const config = loadAppConfig({});
    expect(config.stageName).toBe('prod');
    expect(config.throttling).toEqual({ rateLimit: 10, burstLimit: 20 });
    expect(config.sessionMinutes).toBe(60);
    expect(config.allowedUsernames).toEqual([]);
    expect(config.reservedConcurrentExecutions).toBeUndefined();
    expect(config.apiEndpointType).toBeUndefined();
    expect(config.enableCloudFront).toBe(true);
    expect(config.customDomain).toBeUndefined();
    expect(config.logRetention).toBe(RetentionDays.ONE_MONTH);
    expect(config.tags).toEqual({
      project: 'amylase-sensor',
      'managed-by': 'aws-cdk',
    });

    const configured = loadAppConfig({
      ALLOWED_USERNAMES: ' Researcher , LabUser ',
      CUSTOM_DOMAIN_NAME: 'amylase.example.org',
      ACM_CERTIFICATE_ARN: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
      HOSTED_ZONE_ID: 'Z123',
      HOSTED_ZONE_NAME: 'example.org',
      RESERVED_CONCURRENT_EXECUTIONS: '15',
      API_ENDPOINT_TYPE: 'REGIONAL',
      DISABLE_CLOUDFRONT: '1',
    });
    expect(configured.allowedUsernames).toEqual(['researcher', 'labuser']);
    expect(configured.reservedConcurrentExecutions).toBe(15);
    expect(configured.apiEndpointType).toBe('REGIONAL');
    expect(configured.enableCloudFront).toBe(false);
    expect(configured.customDomain).toEqual({
      domainName: 'amylase.example.org',
      certificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
      hostedZoneId: 'Z123',
      hostedZoneName: 'example.org',
    });
  });
});
