export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, msg, details);
export const unauthorized = (msg = 'Unauthorized') => new HttpError(401, msg);
export const forbidden = (msg = 'Forbidden') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
export const conflict = (msg: string) => new HttpError(409, msg);
export const gone = (msg: string) => new HttpError(410, msg);

/** 429 with how long to wait (sent as Retry-After, in seconds). */
export class TooManyRequests extends HttpError {
  constructor(message: string, public readonly retryAfterMs: number, details?: unknown) {
    super(429, message, details);
  }
}
export const tooMany = (msg: string, retryAfterMs: number, details?: unknown) => new TooManyRequests(msg, retryAfterMs, details);
