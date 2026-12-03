import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { loadAppConfig } from '../../../infra/lib/config/app-config';

describe('loadAppConfig', () => {
  it('targets us-east-1 in the account resolved by the CDK CLI', () => {
    expect(loadAppConfig({ CDK_DEFAULT_ACCOUNT: '123456789012' }).env).toEqual({
      account: '123456789012',
      region: 'us-east-1',
    });
  });

  it('defines a throttled prod stage, 60-minute sessions and one-month log retention', () => {
    const config = loadAppConfig({});
    expect(config.stageName).toBe('prod');
    expect(config.throttling).toEqual({ rateLimit: 10, burstLimit: 20 });
    expect(config.sessionMinutes).toBe(60);
    expect(config.allowedUsernames).toEqual(['aakriti', 'smoketesting']);
    expect(config.logRetention).toBe(RetentionDays.ONE_MONTH);
    expect(config.tags).toEqual({
      project: 'amylase-sensor',
      'managed-by': 'aws-cdk',
    });
  });
});
