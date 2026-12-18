import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppDeps } from '../../app.js';
import type { McpConfig } from '../../config.js';
import { ACCESS_TTL_MS, REFRESH_TTL_MS } from './constants.js';
import { newSecret, sha256Hex } from '../../crypto.js';
import { verifyPkce } from './crypto.js';

type TokenError = 'invalid_request' | 'invalid_grant' | 'unsupported_grant_type';

/** A refusal answered as `400 { error }` (RFC 6749 §5.2). */
class OAuthError extends Error {
  constructor(readonly error: TokenError) {
    super(error);
  }
}

const FORM = 'application/x-www-form-urlencoded';

/** The media type without parameters, lower-cased (`Application/X-WWW-Form-Urlencoded; charset=UTF-8` → the form type). */
function mediaType(header: string | undefined): string | undefined {
  return header?.split(';')[0]!.trim().toLowerCase();
}

/**
 * A single string parameter; absent, empty, repeated (an array) or non-string → `error`
 * (RFC 6749 §3.2: parameters MUST NOT be included more than once).
 */
function required(body: Record<string, unknown>, name: string, error: TokenError): string {
  const value = body[name];
  if (typeof value !== 'string' || value === '') throw new OAuthError(error);
  return value;
}

/** Like `required`, but absence is fine; a present value must still be a single non-empty string. */
function optional(body: Record<string, unknown>, name: string, error: TokenError): string | undefined {
  return body[name] === undefined ? undefined : required(body, name, error);
}

/**
 * POST /oauth/token (spec Flow 6–7), called by Claude from Anthropic's servers. Form-urlencoded
 * only. Codes are single use (a reused one revokes the grant it produced); refresh tokens rotate
 * (a replayed one revokes the whole grant), and every refresh refusal is `invalid_grant`.
 * Responses carry `Cache-Control: no-store`. Never logs the body, codes, verifiers or tokens.
 */
export function registerTokenRoute(scope: FastifyInstance, deps: AppDeps, config: McpConfig): void {
  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store').header('pragma', 'no-cache');
  const refuse = (reply: FastifyReply, error: TokenError) => noStore(reply).code(400).send({ error });

  /** A fresh access + refresh pair: the secrets for the response, their hashes for the repo. */
  const newPair = (resource: string) => {
    const now = deps.now();
    const access = newSecret('nra_');
    const refresh = newSecret('nrr_');
    return {
      secrets: { access, refresh },
      stored: {
        access: { tokenHash: sha256Hex(access), expiresAt: new Date(now + ACCESS_TTL_MS), resource },
        refresh: { tokenHash: sha256Hex(refresh), expiresAt: new Date(now + REFRESH_TTL_MS) },
      },
    };
  };
  const issued = (reply: FastifyReply, secrets: { access: string; refresh: string }) =>
    noStore(reply).code(200).send({
      access_token: secrets.access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: secrets.refresh,
    });

  async function authorizationCode(request: FastifyRequest, reply: FastifyReply, body: Record<string, unknown>) {
    const code = required(body, 'code', 'invalid_request');
    const verifier = required(body, 'code_verifier', 'invalid_request');
    const redirectUri = required(body, 'redirect_uri', 'invalid_request');
    const clientId = required(body, 'client_id', 'invalid_request');
    const resource = optional(body, 'resource', 'invalid_request');

    // Spent first, atomically; every later check fails on an already-spent code.
    const redeemed = await deps.repos.oauth.redeemAuthCode(sha256Hex(code), new Date(deps.now()));
    if (redeemed.kind === 'reused') {
      // Null when the first redemption failed its checks (or has not created its grant yet).
      if (redeemed.grantId !== null) {
        await deps.repos.oauth.revokeGrant(redeemed.grantId, new Date(deps.now()));
        request.log.warn({ grantId: redeemed.grantId }, 'oauth code reused; grant revoked');
      }
      throw new OAuthError('invalid_grant');
    }
    if (redeemed.kind === 'invalid') throw new OAuthError('invalid_grant');

    const row = redeemed.code;
    if (
      !verifyPkce(verifier, row.codeChallenge)
      || redirectUri !== row.redirectUri
      || clientId !== row.clientId
      || (resource !== undefined && resource !== row.resource)
    ) {
      throw new OAuthError('invalid_grant');
    }

    const pair = newPair(row.resource);
    const grant = await deps.repos.oauth.createGrant({
      userId: row.userId,
      clientId: row.clientId,
      clientName: row.clientName,
      authCodeId: row.id,
      ...pair.stored,
    });
    request.log.info({ grantId: grant.id, clientId: grant.clientId }, 'oauth grant created');
    return issued(reply, pair.secrets);
  }

  async function refreshToken(request: FastifyRequest, reply: FastifyReply, body: Record<string, unknown>) {
    const token = required(body, 'refresh_token', 'invalid_grant');
    const clientId = required(body, 'client_id', 'invalid_grant');
    // A refreshed access token is always for this server's MCP URL; asking for another resource
    // would yield a token the bearer check refuses. Checked before rotating, so nothing is spent.
    const resource = optional(body, 'resource', 'invalid_grant');
    if (resource !== undefined && resource !== config.resource) throw new OAuthError('invalid_grant');

    const pair = newPair(config.resource);
    const rotated = await deps.repos.oauth.rotateRefreshToken(sha256Hex(token), clientId, new Date(deps.now()), pair.stored);
    if (rotated.kind === 'reused') {
      await deps.repos.oauth.revokeGrant(rotated.grantId, new Date(deps.now()));
      request.log.warn({ grantId: rotated.grantId }, 'oauth refresh token reused; grant revoked');
      throw new OAuthError('invalid_grant');
    }
    if (rotated.kind === 'invalid') throw new OAuthError('invalid_grant');
    return issued(reply, pair.secrets);
  }

  scope.post('/oauth/token', {
    // Errors thrown before the handler (415 media type, malformed JSON, 413 body too large) are
    // the client's: answer them in the OAuth shape. Log only the error's name and code: a JSON
    // parse error's message quotes the body.
    errorHandler(error: FastifyError, request, reply) {
      if (error instanceof OAuthError) return refuse(reply, error.error);
      const status = error.statusCode ?? 500;
      if (status >= 400 && status < 500) {
        request.log.info({ errName: error.name, errCode: error.code }, 'oauth token request rejected');
        return refuse(reply, 'invalid_request');
      }
      // Only the name: a repository error can quote its query arguments (token hashes).
      request.log.error({ errName: error.name, errCode: error.code }, 'oauth token endpoint failed');
      return noStore(reply).code(500).send({ error: 'server_error' });
    },
  }, async (request, reply) => {
    const body = request.body;
    if (mediaType(request.headers['content-type']) !== FORM || typeof body !== 'object' || body === null) {
      throw new OAuthError('invalid_request');
    }
    const form = body as Record<string, unknown>;
    const grantType = required(form, 'grant_type', 'invalid_request');
    if (grantType === 'authorization_code') return authorizationCode(request, reply, form);
    if (grantType === 'refresh_token') return refreshToken(request, reply, form);
    throw new OAuthError('unsupported_grant_type');
  });
}
