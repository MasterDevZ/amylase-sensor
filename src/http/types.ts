export interface HttpRequest {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: string | undefined;
  /** Values captured from :name segments of the matched route. */
  readonly params: Readonly<Record<string, string>>;
  /** API Gateway stage name, e.g. "prod"; empty when not served from a stage. */
  readonly stage: string;
  /** Client IP address as seen by API Gateway; empty when unknown. */
  readonly sourceIp: string;
}

export interface HttpResponse {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Each entry becomes its own Set-Cookie header. */
  readonly cookies?: readonly string[];
}

/** Handles one HTTP route; implementations stay independent of the hosting platform. */
export interface RouteHandler {
  handle(request: HttpRequest): HttpResponse | Promise<HttpResponse>;
}
