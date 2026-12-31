import { STATUS_CODES } from 'node:http';
import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { DomainError, type ErrorKind } from '../errors.ts';

const statusByKind = {
  invalid: 400,
  missing: 404,
  conflict: 409,
  unavailable: 503,
} as const satisfies Record<ErrorKind, number>;

export function success<T>(data: T) {
  return { code: 200, success: true, data, message: 'Success' };
}

export function failure(code: number, message = STATUS_CODES[code]) {
  return { code, success: false, data: null, message };
}

export const handleError: ErrorHandler = (error, c) => {
  if (error instanceof HTTPException) {
    const challenge = error.res?.headers.get('WWW-Authenticate');
    if (challenge) c.header('WWW-Authenticate', challenge);
    return c.json(failure(error.status, error.message || undefined), error.status);
  }
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join('.') || 'request';
    return c.json(failure(400, `Invalid ${field}: ${issue?.message}`), 400);
  }
  if (error instanceof DomainError) {
    const status = statusByKind[error.kind];
    return c.json(failure(status, error.message), status);
  }
  console.error('Request failed', {
    traceId: c.get('requestId'),
    error: error.name,
    code: 'code' in error ? error.code : undefined,
  });
  return c.json(failure(500), 500);
};
