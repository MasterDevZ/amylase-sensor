import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import { Architecture, type IFunction, LoggingFormat, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface NodejsLambdaProps {
  /** Absolute path to the TypeScript file exporting "handler". */
  readonly entry: string;
  readonly description?: string;
  /** @default 256 */
  readonly memorySize?: number;
  /** @default Duration.seconds(10) */
  readonly timeout?: Duration;
  /** @default RetentionDays.ONE_WEEK */
  readonly logRetention?: RetentionDays;
  readonly reservedConcurrentExecutions?: number;
  readonly environment?: Readonly<Record<string, string>>;
  /** Bundle the AWS SDK instead of using the runtime's copy, pinning the tested version. @default false */
  readonly bundleAwsSdk?: boolean;
  /** Extra commands run after esbuild, given the project root and the asset output directory. */
  readonly afterBundling?: (inputDir: string, outputDir: string) => string[];
}

/** A TypeScript Lambda function bundled with esbuild, with production defaults and a retained log group. */
export class NodejsLambda extends Construct {
  public readonly lambdaFunction: IFunction;

  constructor(scope: Construct, id: string, props: NodejsLambdaProps) {
    super(scope, id);

    const logGroup = new LogGroup(this, 'LogGroup', {
      retention: props.logRetention ?? RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    this.lambdaFunction = new NodejsFunction(this, 'Function', {
      entry: props.entry,
      description: props.description,
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      memorySize: props.memorySize ?? 256,
      timeout: props.timeout ?? Duration.seconds(10),
      ...(props.reservedConcurrentExecutions === undefined
        ? {}
        : { reservedConcurrentExecutions: props.reservedConcurrentExecutions }),
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        ...props.environment,
      },
      logGroup,
      loggingFormat: LoggingFormat.JSON,
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node22',
        ...(props.bundleAwsSdk === true ? { externalModules: [] } : {}),
        ...(props.afterBundling === undefined
          ? {}
          : {
              commandHooks: {
                beforeBundling: () => [],
                beforeInstall: () => [],
                afterBundling: props.afterBundling,
              },
            }),
      },
    });
  }
}
