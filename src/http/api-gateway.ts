import type { APIGatewayProxyResult } from 'aws-lambda';
import { errorResponse } from './responses';
import type { HttpRequest, HttpResponse, RouteHandler } from './types';

/** The API Gateway proxy event fields this adapter relies on. */
export interface ProxyEvent {
  readonly httpMethod: string;
  readonly path: string;
  readonly queryStringParameters?: Record<string, string> | null;
  readonly headers?: Record<string, string> | null;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
  readonly requestContext?: {
    readonly stage?: string;
    readonly identity?: { readonly sourceIp?: string };
  };
}

export type Logger = Pick<Console, 'info' | 'error'>;

const lowerCaseKeys = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));

const decodeBody = (event: ProxyEvent): string | undefined => {
  if (event.body === null || event.body === undefined) {
    return undefined;
  }
  return event.isBase64Encoded === true
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
};

export const toHttpRequest = (event: ProxyEvent): HttpRequest => ({
  method: event.httpMethod,
  path: event.path,
  query: event.queryStringParameters ?? {},
  headers: lowerCaseKeys(event.headers ?? {}),
  body: decodeBody(event),
  params: {},
  stage: event.requestContext?.stage ?? '',
  sourceIp: event.requestContext?.identity?.sourceIp ?? '',
});

const toProxyResult = (response: HttpResponse): APIGatewayProxyResult => ({
  statusCode: response.statusCode,
  headers: { ...response.headers },
  ...(response.cookies === undefined || response.cookies.length === 0
    ? {}
    : { multiValueHeaders: { 'Set-Cookie': [...response.cookies] } }),
  body: response.body,
});

/** Adapts a platform-agnostic RouteHandler to an API Gateway REST (Lambda proxy) handler. */
export const createProxyHandler =
  (app: RouteHandler, logger: Logger = console) =>
  async (event: ProxyEvent): Promise<APIGatewayProxyResult> => {
    const request = toHttpRequest(event);
    const sourceIp = request.sourceIp;
    let response: HttpResponse;
    try {
      response = await app.handle(request);
    } catch (error) {
      logger.error('Unhandled route error', {
        method: request.method,
        path: request.path,
        sourceIp,
        error,
      });
      response = errorResponse(
        500,
        'Something went wrong on our side. Please try again in a moment.',
      );
    }
    logger.info('Request handled', {
      method: request.method,
      path: request.path,
      statusCode: response.statusCode,
      sourceIp,
    });
    return toProxyResult(response);
  };
