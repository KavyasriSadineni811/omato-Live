export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
    request_id: string;
  };
}

export function buildErrorEnvelope(
  code: string,
  message: string,
  requestId: string,
  details?: unknown
): ErrorEnvelope {
  const error: ErrorEnvelope['error'] = {
    code,
    message,
    request_id: requestId
  };
  if (details !== undefined) {
    error.details = details;
  }
  return { error };
}

export const Errors = {
  unauthorized: (msg = 'Authentication required') => new AppError(401, 'UNAUTHORIZED', msg),
  forbidden: (msg = 'Insufficient permissions') => new AppError(403, 'FORBIDDEN', msg),
  notFound: (resource: string, id?: string) =>
    new AppError(404, 'NOT_FOUND', id ? `${resource} '${id}' not found` : `${resource} not found`),
  badRequest: (code: string, msg: string, details?: unknown) =>
    new AppError(400, code, msg, details),
  conflict: (code: string, msg: string, details?: unknown) =>
    new AppError(409, code, msg, details),
  unprocessable: (code: string, msg: string, details?: unknown) =>
    new AppError(422, code, msg, details),
  rateLimited: (retryAfterSeconds: number) =>
    new AppError(429, 'RATE_LIMITED', `Rate limit exceeded. Retry after ${retryAfterSeconds}s`, {
      retry_after_seconds: retryAfterSeconds
    })
};
