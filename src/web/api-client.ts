import { CLIENT_HEADER } from '../http/client-header';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const errorDetails = async (
  response: Response,
): Promise<{ readonly message: string; readonly blocked: boolean }> => {
  try {
    const body = (await response.json()) as {
      error?: unknown;
      message?: unknown;
      blocked?: unknown;
    };
    const text =
      typeof body.error === 'string'
        ? body.error
        : typeof body.message === 'string'
          ? body.message
          : undefined;
    if (text !== undefined) {
      return { message: text, blocked: body.blocked === true };
    }
  } catch {
    // Fall through to the generic message below.
  }
  return {
    message: `The server returned an error (${String(response.status)}).`,
    blocked: false,
  };
};

/** Talks to the app's own API (same origin, session cookie) and to S3 upload links. */
export class ApiClient {
  /** @param onUnauthorized called when the sign-in has ended (any 401 answer). */
  constructor(private readonly onUnauthorized?: () => void) {}

  get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  post<T>(path: string, body: unknown = {}): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  async upload(url: string, contentType: string, body: Blob): Promise<void> {
    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
    });
    if (!response.ok) {
      throw new ApiError(
        response.status,
        `Photo upload failed (${String(response.status)}). Please try again.`,
      );
    }
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': CLIENT_HEADER },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiError(0, 'No connection. Check the internet connection and try again.');
    }
    if (!response.ok) {
      if (response.status === 401) {
        this.onUnauthorized?.();
      }
      const details = await errorDetails(response);
      if (details.blocked) {
        // The server now serves the "device blocked" page for this device.
        window.setTimeout(() => {
          window.location.reload();
        }, 4000);
      }
      throw new ApiError(response.status, details.message);
    }
    return (await response.json()) as T;
  }
}
