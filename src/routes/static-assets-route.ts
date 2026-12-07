import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { assetResponse, errorResponse } from '../http/responses';
import type { HttpRequest, HttpResponse, RouteHandler } from '../http/types';

export interface AssetSource {
  read(name: string): string | undefined;
}

/** Reads bundled web assets once from a directory and caches them for the life of the Lambda. */
export class FileAssetSource implements AssetSource {
  private readonly cache = new Map<string, string | undefined>();

  constructor(private readonly directory: string) {}

  read(name: string): string | undefined {
    if (!this.cache.has(name)) {
      const file = path.join(this.directory, name);
      this.cache.set(name, existsSync(file) ? readFileSync(file, 'utf8') : undefined);
    }
    return this.cache.get(name);
  }
}

const ASSET_TYPES = new Map<string, string>([
  ['app.js', 'text/javascript; charset=utf-8'],
  ['app.css', 'text/css; charset=utf-8'],
  ['icon.svg', 'image/svg+xml'],
  ['hero.svg', 'image/svg+xml'],
]);

/** Content Security Policy that allows only this site plus direct photo uploads to the session bucket. */
export const contentSecurityPolicy = (bucketHosts: readonly string[]): string =>
  [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' blob: data:",
    `connect-src 'self' ${bucketHosts.map((host) => `https://${host}`).join(' ')}`,
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

/** GET /assets/:name - the web client's script, stylesheet and images. Versioned URLs (?v=) are cached for a year. */
export class StaticAssetsRoute implements RouteHandler {
  constructor(private readonly assets: AssetSource) {}

  handle(request: HttpRequest): HttpResponse {
    const name = request.params.name ?? '';
    const type = ASSET_TYPES.get(name);
    const body = type === undefined ? undefined : this.assets.read(name);
    const versioned = (request.query.v ?? '') !== '';
    return type === undefined || body === undefined
      ? errorResponse(404, 'Sorry, we could not find what you requested.')
      : assetResponse(type, body, versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
  }
}
