import { RemovalPolicy, Size, Stack } from 'aws-cdk-lib';
import {
  AccessLogFormat,
  EndpointType,
  LambdaIntegration,
  LogGroupLogDestination,
  RestApi,
} from 'aws-cdk-lib/aws-apigateway';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export interface ApiThrottling {
  /** Steady-state requests per second for the stage. */
  readonly rateLimit: number;
  /** Maximum request burst for the stage. */
  readonly burstLimit: number;
}

export interface LambdaProxyRestApiProps {
  /** Function that receives every request through the Lambda proxy integration. */
  readonly handler: IFunction;
  readonly apiName: string;
  readonly description?: string;
  readonly stageName: string;
  readonly throttling: ApiThrottling;
  readonly accessLogRetention?: RetentionDays;
  /** Methods forwarded to the function; API Gateway rejects all others. @default ['GET'] */
  readonly allowedMethods?: readonly string[];
  /** @default REGIONAL */
  readonly endpointType?: EndpointType;
}

/** Public REST API forwarding every path to a single Lambda function with throttling and access logs. */
export class LambdaProxyRestApi extends Construct {
  public readonly restApi: RestApi;
  public readonly url: string;
  /** Browser origin of the API's pages, e.g. https://abc123.execute-api.us-east-1.amazonaws.com */
  public readonly origin: string;
  public readonly stageArn: string;

  constructor(scope: Construct, id: string, props: LambdaProxyRestApiProps) {
    super(scope, id);

    const accessLogs = new LogGroup(this, 'AccessLogs', {
      ...(props.accessLogRetention === undefined ? {} : { retention: props.accessLogRetention }),
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const api = new RestApi(this, 'RestApi', {
      restApiName: props.apiName,
      description: props.description,
      endpointConfiguration: { types: [props.endpointType ?? EndpointType.REGIONAL] },
      minCompressionSize: Size.kibibytes(1),
      cloudWatchRole: false,
      deployOptions: {
        stageName: props.stageName,
        throttlingRateLimit: props.throttling.rateLimit,
        throttlingBurstLimit: props.throttling.burstLimit,
        accessLogDestination: new LogGroupLogDestination(accessLogs),
        accessLogFormat: AccessLogFormat.jsonWithStandardFields({
          caller: false,
          httpMethod: true,
          ip: true,
          protocol: true,
          requestTime: true,
          resourcePath: true,
          responseLength: true,
          status: true,
          user: false,
        }),
      },
    });

    const integration = new LambdaIntegration(props.handler, { allowTestInvoke: false });
    const proxy = api.root.addResource('{proxy+}');
    for (const method of props.allowedMethods ?? ['GET']) {
      api.root.addMethod(method, integration);
      proxy.addMethod(method, integration);
    }

    this.restApi = api;
    this.url = api.url;
    const { region, urlSuffix } = Stack.of(this);
    this.origin = `https://${api.restApiId}.execute-api.${region}.${urlSuffix}`;
    this.stageArn = `arn:${Stack.of(this).partition}:apigateway:${region}::/restapis/${api.restApiId}/stages/${props.stageName}`;
  }
}
