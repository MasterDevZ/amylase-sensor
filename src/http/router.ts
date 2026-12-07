import type { HttpRequest, HttpResponse, RouteHandler } from './types';

export interface Route {
  readonly method: string;
  /** Literal segments, or ":name" to capture a segment into "request.params" */
  readonly path: string;
  readonly handler: RouteHandler;
}

interface CompiledRoute {
  readonly method: string;
  readonly segments: readonly string[];
  readonly handler: RouteHandler;
}

const segmentsOf = (path: string): string[] => path.split('/').filter((segment) => segment !== '');

const decode = (segment: string): string | undefined => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
};

const match = (
  route: CompiledRoute,
  method: string,
  segments: readonly string[],
): Record<string, string> | undefined => {
  if (route.method !== method || route.segments.length !== segments.length) {
    return undefined;
  }
  const params: Record<string, string> = {};
  for (const [index, expected] of route.segments.entries()) {
    const actual = segments[index] ?? '';
    if (expected.startsWith(':')) {
      const value = decode(actual);
      if (value === undefined) {
        return undefined;
      }
      params[expected.slice(1)] = value;
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return params;
};

/** Dispatches each request to the first route matching its method and path, else to the fallback. */
export class Router implements RouteHandler {
  private readonly routes: readonly CompiledRoute[];

  constructor(
    routes: readonly Route[],
    private readonly fallback: RouteHandler,
  ) {
    this.routes = routes.map((route) => ({
      method: route.method.toUpperCase(),
      segments: segmentsOf(route.path),
      handler: route.handler,
    }));
  }

  handle(request: HttpRequest): HttpResponse | Promise<HttpResponse> {
    const method = request.method.toUpperCase();
    const segments = segmentsOf(request.path);
    for (const route of this.routes) {
      const params = match(route, method, segments);
      if (params !== undefined) {
        return route.handler.handle({ ...request, params });
      }
    }
    return this.fallback.handle(request);
  }
}
