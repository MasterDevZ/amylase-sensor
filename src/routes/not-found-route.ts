import { jsonResponse, redirectResponse } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';
import { pagePath } from './page-routes';

/** Fallback: unknown API and asset paths get 404; any other page address goes to the sign-in page. */
export class NotFoundRoute implements RouteHandler {
  constructor(private readonly basePath?: string) {}

  handle(request: HttpRequest): HttpResponse {
    const [first] = request.path.split('/').filter((segment) => segment !== '');
    const login = pagePath(request.stage, 'login', this.basePath);
    if (
      request.method.toUpperCase() === 'GET' &&
      first !== 'api' &&
      first !== 'assets' &&
      login !== undefined
    ) {
      return redirectResponse(login);
    }
    return jsonResponse(404, { error: 'Sorry, we could not find what you requested.' });
  }
}
