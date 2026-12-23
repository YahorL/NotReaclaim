import { describe, it, expect } from 'vitest';
import * as z from 'zod';
import { NotFoundError, ConflictError } from '@notreclaim/db';
import { SettingsRequiredError } from '@notreclaim/core';
import { GoogleNotConnectedError, GoogleApiError, GoogleAuthError, GoogleGrantRevokedError, GoogleNetworkError, GoogleTimeoutError } from '@notreclaim/google';
import { BadRequestError, mapDomainError } from '../src/errors.js';

describe('mapDomainError', () => {
  it('takes no status from an error that only looks like a client error', () => {
    // A failed upstream call (gaxios) and any other library error can carry a 4xx of their own.
    for (const fields of [
      { status: 400, response: { status: 400 } }, { statusCode: 404 }, { statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' },
    ]) {
      expect(mapDomainError(Object.assign(new Error('upstream'), fields))).toEqual({
        status: 500, code: 'internal_error', message: 'Internal Server Error',
      });
    }
  });

  it('maps domain errors to HTTP statuses', () => {
    expect(mapDomainError(new NotFoundError('x')).status).toBe(404);
    expect(mapDomainError(new ConflictError('x')).status).toBe(409);
    expect(mapDomainError(new SettingsRequiredError('u1')).status).toBe(409);
    expect(mapDomainError(new GoogleNotConnectedError('u1')).status).toBe(409);
    expect(mapDomainError(new GoogleApiError(500, 'boom')).status).toBe(502);
    expect(mapDomainError(new GoogleAuthError('invalid_grant'))).toMatchObject({
      status: 409,
      code: 'google_auth_broken',
    });
    let zerr: unknown;
    try { z.object({ a: z.string() }).parse({}); } catch (e) { zerr = e; }
    expect(zerr).toBeInstanceOf(z.ZodError);
    expect(mapDomainError(zerr).status).toBe(400);
    expect(mapDomainError(new Error('other')).status).toBe(500);
  });

  it('maps BadRequestError to 400 bad_request', () => {
    expect(mapDomainError(new BadRequestError('Only task blocks can be moved'))).toEqual({
      status: 400,
      code: 'bad_request',
      message: 'Only task blocks can be moved',
    });
  });

  it('turns a validation failure into one readable sentence per problem, not zod\'s JSON dump', () => {
    const schema = z.object({
      email: z.email(),
      hours: z.array(z.object({ end: z.number().min(0) })),
    }).refine(() => false, { message: 'the whole body is wrong' });
    const result = schema.safeParse({ email: 'nope', hours: [{ end: 1 }, { end: -1 }] });
    expect(result.success).toBe(false);
    const mapped = mapDomainError((result as { error: z.ZodError }).error);
    expect(mapped).toEqual({
      status: 400,
      code: 'validation_error',
      // zod 4's default wording (zod 3 said "Invalid email" / "Number must be greater than or equal to 0").
      message: 'email: Invalid email address; hours.1.end: Too small: expected number to be >=0; the whole body is wrong',
    });
  });

  it('prints a body-level (path-less) issue as the bare message', () => {
    const result = z.object({}).refine(() => false, { message: 'empty update' }).safeParse({});
    expect(mapDomainError((result as { error: z.ZodError }).error).message).toBe('empty update');
  });

  it('maps a Google request timeout like any failed Google call (502), not a broken connection', () => {
    expect(mapDomainError(new GoogleTimeoutError(15_000))).toMatchObject({ status: 502, code: 'google_api_error' });
  });

  it('never sends Google\'s raw response body to the client: a generic line with the status', () => {
    const raw = '{"error":{"code":403,"message":"Calendar usage limits exceeded.","errors":[{"domain":"usageLimits","reason":"quotaExceeded"}]}}';
    expect(mapDomainError(new GoogleApiError(403, raw, 'quotaExceeded', 'usageLimits'))).toEqual({
      status: 502, code: 'google_api_error', message: 'Google Calendar request failed (HTTP 403)',
    });
    // A timeout got no answer at all: no made-up HTTP status in the user's message.
    expect(mapDomainError(new GoogleTimeoutError(15_000))).toEqual({
      status: 502, code: 'google_api_error', message: 'Google Calendar did not respond in time',
    });
    // Nor does a request that never reached Google (its "503" is the client's convention).
    expect(mapDomainError(new GoogleNetworkError(new TypeError('fetch failed')))).toEqual({
      status: 502, code: 'google_api_error', message: 'Google Calendar could not be reached',
    });
  });

  it('replaces Google\'s raw auth message with an actionable one', () => {
    // The raw text ("invalid_grant", a gaxios stack line) is for the logs, not for a user
    // staring at a failed replan.
    for (const error of [new GoogleAuthError('invalid_grant'), new GoogleGrantRevokedError('invalid_grant')]) {
      expect(mapDomainError(error)).toEqual({
        status: 409,
        code: 'google_auth_broken',
        message: 'Google connection needs reconnecting',
      });
    }
  });
});
