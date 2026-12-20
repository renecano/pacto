import type { ErrorCode } from '@pacto/protocol';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export const badRequest = (msg: string, details?: Record<string, unknown>) =>
  new HttpError(400, 'bad_request', msg, details);
export const unauthorized = (msg = 'missing or invalid token') =>
  new HttpError(401, 'unauthorized', msg);
export const forbidden = (msg: string, details?: Record<string, unknown>) =>
  new HttpError(403, 'forbidden', msg, details);
export const humanRequired = (msg: string) => new HttpError(403, 'human_required', msg);
export const notFound = (what: string) => new HttpError(404, 'not_found', `${what} not found`);
export const conflict = (msg: string, details?: Record<string, unknown>) =>
  new HttpError(409, 'conflict', msg, details);
export const versionMismatch = (current: number) =>
  new HttpError(409, 'version_mismatch', `stale version, current is ${current}`, { current });
