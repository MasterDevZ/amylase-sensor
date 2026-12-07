import type { HttpRequest } from '../../../src/http/types';

export const request = (overrides: Partial<HttpRequest> = {}): HttpRequest => ({
  method: 'GET',
  path: '/',
  query: {},
  headers: {},
  body: undefined,
  params: {},
  stage: 'prod',
  sourceIp: '203.0.113.10',
  ...overrides,
});
