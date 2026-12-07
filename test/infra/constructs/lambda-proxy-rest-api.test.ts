import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { LambdaProxyRestApi } from '../../../infra/lib/constructs/lambda-proxy-rest-api';

const synthesize = (allowedMethods?: readonly string[]): Template => {
  const stack = new Stack(new App(), 'TestStack');
  const handler = new LambdaFunction(stack, 'Handler', {
    runtime: Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: Code.fromInline('exports.handler = async () => ({ statusCode: 200, body: "ok" });'),
  });
  new LambdaProxyRestApi(stack, 'Api', {
    handler,
    apiName: 'test-api',
    stageName: 'test',
    throttling: { rateLimit: 5, burstLimit: 10 },
    accessLogRetention: RetentionDays.ONE_MONTH,
    allowedMethods,
  });
  return Template.fromStack(stack);
};

describe('LambdaProxyRestApi', () => {
  it('creates a regional REST API with a throttled stage and retained access logs', () => {
    const template = synthesize();
    template.hasResourceProperties('AWS::ApiGateway::RestApi', {
      Name: 'test-api',
      EndpointConfiguration: { Types: ['REGIONAL'] },
    });
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      StageName: 'test',
      AccessLogSetting: {
        DestinationArn: Match.anyValue(),
        Format: Match.stringLikeRegexp('httpMethod'),
      },
      MethodSettings: Match.arrayWith([
        Match.objectLike({
          ThrottlingRateLimit: 5,
          ThrottlingBurstLimit: 10,
        }),
      ]),
    });
    template.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'Retain',
      Properties: { RetentionInDays: 30 },
    });
  });

  it('forwards only GET on / and /{proxy+} by default', () => {
    const template = synthesize();
    template.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: '{proxy+}' });
    template.resourceCountIs('AWS::ApiGateway::Method', 2);
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'GET',
      AuthorizationType: 'NONE',
      Integration: { Type: 'AWS_PROXY' },
    });
  });

  it('accepts method overrides', () => {
    const template = synthesize(['GET', 'POST']);
    template.resourceCountIs('AWS::ApiGateway::Method', 4);
    template.resourcePropertiesCountIs('AWS::ApiGateway::Method', { HttpMethod: 'POST' }, 2);
  });

  it('never creates an account-level API Gateway CloudWatch role resource', () => {
    const template = synthesize();
    template.resourceCountIs('AWS::IAM::Role', 1);
    template.resourceCountIs('AWS::ApiGateway::Account', 0);
  });
});
