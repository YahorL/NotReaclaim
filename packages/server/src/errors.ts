import * as z from 'zod';
import { NotFoundError, ConflictError } from '@notreclaim/db';
import { SettingsRequiredError } from '@notreclaim/core';
import { GoogleNotConnectedError, GoogleApiError, GoogleAuthError, GoogleNetworkError, GoogleTimeoutError } from '@notreclaim/google';

/** A request the caller must change before it can succeed (400 `bad_request`), e.g. a guard refusing a write. */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

export interface MappedError {
  status: number;
  code: string;
  message: string;
}

/**
 * One readable sentence per validation problem — `field.path: reason`, or the bare reason for a
 * body-level rule — joined with "; ". Replaces zod's own `message`, a JSON dump of the issues.
 * The reason is the issue's own message: an app-level one where a schema sets it, else zod 4's
 * default wording. A different wording for zod's defaults belongs here, as a
 * `z.config({ customError })` error map: it also reaches the MCP SDK's own tool-input check,
 * which formats its issues itself and never comes through this function.
 */
function validationMessage(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

/** Map any thrown value to an HTTP status + safe code/message. */
export function mapDomainError(error: unknown): MappedError {
  if (error instanceof z.ZodError) {
    return { status: 400, code: 'validation_error', message: validationMessage(error.issues) };
  }
  if (error instanceof BadRequestError) {
    return { status: 400, code: 'bad_request', message: error.message };
  }
  if (error instanceof NotFoundError) {
    return { status: 404, code: 'not_found', message: error.message };
  }
  if (error instanceof ConflictError) {
    return { status: 409, code: 'conflict', message: error.message };
  }
  if (error instanceof SettingsRequiredError) {
    return { status: 409, code: 'settings_required', message: error.message };
  }
  if (error instanceof GoogleNotConnectedError) {
    return { status: 409, code: 'google_not_connected', message: error.message };
  }
  // The stored grant is unusable — the user must re-consent, so this is a conflict, not a 500.
  // Google's own wording ("invalid_grant") is meaningless to a user, so it stays in the logs.
  if (error instanceof GoogleAuthError) {
    return { status: 409, code: 'google_auth_broken', message: 'Google connection needs reconnecting' };
  }
  // A GoogleApiError's message carries Google's raw response body: unbounded, and not for a
  // user. The client gets a generic line; the error itself is logged (app.ts, at warn).
  if (error instanceof GoogleTimeoutError) {
    return { status: 502, code: 'google_api_error', message: 'Google Calendar did not respond in time' };
  }
  if (error instanceof GoogleNetworkError) {
    return { status: 502, code: 'google_api_error', message: 'Google Calendar could not be reached' };
  }
  if (error instanceof GoogleApiError) {
    return { status: 502, code: 'google_api_error', message: `Google Calendar request failed (HTTP ${error.status})` };
  }
  return { status: 500, code: 'internal_error', message: 'Internal Server Error' };
}
