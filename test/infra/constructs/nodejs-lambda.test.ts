import path from 'node:path';
import { App, Duration, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { NodejsLambda, type NodejsLambdaProps } from '../../../infra/lib/constructs/nodejs-lambda';

const synthesize = (overrides: Partial<NodejsLambdaProps> = {}): Template => {
  const stack = new Stack(new App(), 'TestStack');
  new NodejsLambda(stack, 'Function', {
    entry: path.join(__dirname, '..', 'fixtures', 'handler.ts'),
    ...overrides,
  });
  return Template.fromStack(stack);
};

describe('NodejsLambda', () => {
  it('applies production defaults with retained security log groups', () => {
    const template = synthesize();
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs22.x',
      Architectures: ['arm64'],
      MemorySize: 256,
      Timeout: 10,
    });
    template.hasResource('AWS::Logs::LogGroup', {
      DeletionPolicy: 'Retain',
      Properties: { RetentionInDays: 7 },
    });
  });

  it('accepts overrides including reserved concurrency', () => {
    const template = synthesize({
      description: 'custom',
      memorySize: 512,
      timeout: Duration.seconds(3),
      logRetention: RetentionDays.ONE_MONTH,
      reservedConcurrentExecutions: 10,
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Description: 'custom',
      MemorySize: 512,
      Timeout: 3,
      ReservedConcurrentExecutions: 10,
    });
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 30,
    });
  });

  it('adds environment variables and runs after-bundling commands', () => {
    const afterBundling = jest.fn((_inputDir: string, _outputDir: string) => ['echo bundled']);
    const template = synthesize({
      environment: { TABLE: 'users' },
      bundleAwsSdk: true,
      afterBundling,
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: {
          NODE_OPTIONS: '--enable-source-maps',
          TABLE: 'users',
        },
      },
    });
    expect(afterBundling).toHaveBeenCalledWith(expect.any(String), expect.any(String));
  });
});
