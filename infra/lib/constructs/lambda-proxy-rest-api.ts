import { Size, Stack } from 'aws-cdk-lib';
import { EndpointType, LambdaIntegration, RestApi } from 'aws-cdk-lib/aws-apigateway';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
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
  /** Methods forwarded to the function; API Gateway rejects all others. @default ['GET'] */
  readonly allowedMethods?: readonly string[];
  /** EDGE serves through CloudFront and adds viewer headers such as the country. @default REGIONAL */
  readonly endpointType?: EndpointType;
}

/** Public regional REST API (execute-api URL) forwarding every path to a single Lambda function. */
export class LambdaProxyRestApi extends Construct {
  public readonly url: string;
  /** Browser origin of the API's pages, e.g. https://abc123.execute-api.us-east-1.amazonaws.com */
  public readonly origin: string;

  constructor(scope: Construct, id: string, props: LambdaProxyRestApiProps) {
    super(scope, id);

    const api = new RestApi(this, 'RestApi', {
      restApiName: props.apiName,
      description: props.description,
      endpointConfiguration: { types: [props.endpointType ?? EndpointType.REGIONAL] },
      minCompressionSize: Size.kibibytes(1),
      // The account-level API Gateway CloudWatch role is shared; this stack must never own it.
      cloudWatchRole: false,
      deployOptions: {
        stageName: props.stageName,
        throttlingRateLimit: props.throttling.rateLimit,
        throttlingBurstLimit: props.throttling.burstLimit,
      },
    });

    const integration = new LambdaIntegration(props.handler, { allowTestInvoke: false });
    const proxy = api.root.addResource('{proxy+}');
    for (const method of props.allowedMethods ?? ['GET']) {
      api.root.addMethod(method, integration);
      proxy.addMethod(method, integration);
    }

    this.url = api.url;
    const { region, urlSuffix } = Stack.of(this);
    this.origin = `https://${api.restApiId}.execute-api.${region}.${urlSuffix}`;
  }
}
