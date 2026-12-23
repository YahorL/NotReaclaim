import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GoogleApiError, GoogleAuthError } from '@notreclaim/google';
import type { AppDeps } from '../../app.js';
import type { McpConfig } from '../../config.js';
import { CimdError, type ClientMetadata } from './cimd.js';
import { CODE_TTL_MS } from './constants.js';
import { newSecret, safeEqual, sha256Hex } from '../../crypto.js';
import { pageHeaders, renderConsentPage, renderErrorPage } from './pages.js';
import { csrfFor, readTx, signTx, txCookieName, txCookieOptions, TX_COOKIE_MAX_AGE_S, type TxClaims } from './tx.js';

type CimdResolver = { resolve(clientId: string): Promise<ClientMetadata> };

const NOT_LINKED =
  'This Google account is not linked to a NotReclaim user. Sign in to NotReclaim on your tailnet and link Google in Settings first.';
const EXPIRED = 'This sign-in has expired or was started in another browser. Start again from your app.';
const GOOGLE_FAILED = 'Google sign-in was cancelled or failed. Start again from your app.';
const GOOGLE_UNUSABLE = 'Google could not be reached. Wait a minute, then start again from your app.';
/** A PKCE S256 challenge is base64url(SHA-256): exactly 43 characters. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** The client's state rides inside the tx, which travels as Google's `state` in a URL. */
const MAX_STATE_LENGTH = 4096;
/** Bound for the logged client_id (an anonymous request's text). */
const MAX_LOGGED_CLIENT_ID = 512;

/** A failure shown to the browser as the error page; `message` is always a fixed string, never request input. */
class PageError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** A single string param; a repeated (array) or non-string value is a PageError. */
function param(source: unknown, name: string): string | undefined {
  const value = typeof source === 'object' && source !== null ? (source as Record<string, unknown>)[name] : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new PageError(`The request has more than one ${name}, or a malformed one.`);
  return value;
}

function hostOf(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).host || undefined;
  } catch {
    return undefined;
  }
}

/** The host named on the consent page: the client id's (a CIMD URL), else the redirect URI's (a static client id). */
function clientHostOf(tx: TxClaims): string {
  return hostOf(tx.cid) ?? hostOf(tx.ru) ?? '';
}

/**
 * The browser half of the OAuth authorization server: authorize (validate, resolve the client,
 * hand off to Google), the identity-only Google callback (existing linked users only), and the
 * explicit consent. Every failure renders the error page — never a redirect, so an unvalidated
 * redirect URI is never followed — and every response carries `pageHeaders`.
 */
export function registerAuthorizeRoutes(
  scope: FastifyInstance,
  deps: AppDeps,
  config: McpConfig,
  resolver: CimdResolver,
): void {
  const headers = pageHeaders(config);
  const cookieName = txCookieName(config);
  const cookieOptions = txCookieOptions(config);
  const callbackUrl = `${config.publicUrl}/oauth/google/callback`;

  const sendPage = (reply: FastifyReply, status: number, html: string) =>
    reply.code(status).headers(headers).type('text/html; charset=utf-8').send(html);
  const redirect = (reply: FastifyReply, location: string) => reply.headers(headers).redirect(location, 302);

  /** A PageError renders its message; anything else is logged and renders a generic page (never JSON). */
  const handle = (fn: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await fn(request, reply);
      } catch (err) {
        if (err instanceof PageError) return sendPage(reply, err.status, renderErrorPage(err.message));
        request.log.error(err, 'oauth page handler failed');
        return sendPage(reply, 500, renderErrorPage('Something went wrong. Start again from your app.'));
      }
    };

  const resolveClient = async (request: FastifyRequest, clientId: string): Promise<ClientMetadata> => {
    if (config.staticClientId !== undefined && clientId === config.staticClientId) {
      return { clientId, clientName: 'Custom client', redirectUris: config.allowedRedirectUris };
    }
    try {
      return await resolver.resolve(clientId);
    } catch (err) {
      // CimdError messages are fixed strings; anything else is reduced to its name.
      request.log.warn({ reason: err instanceof CimdError ? err.message : err instanceof Error ? err.name : 'unknown' }, 'oauth client rejected');
      throw new PageError('This app is not allowed to connect, or its client metadata could not be loaded.');
    }
  };

  scope.get('/oauth/authorize', handle(async (request, reply) => {
    const q = request.query;
    const rawClientId = (q as Record<string, unknown>).client_id;
    const loggedId = typeof rawClientId === 'string' ? rawClientId : undefined;
    request.log.info({ clientId: loggedId?.slice(0, MAX_LOGGED_CLIENT_ID), clientHost: hostOf(loggedId) }, 'oauth authorize');

    // Every local check before the client metadata fetch.
    const clientId = param(q, 'client_id');
    if (!clientId) throw new PageError('The request has no client_id.');
    if (param(q, 'response_type') !== 'code') throw new PageError('Only response_type=code is supported.');
    const challenge = param(q, 'code_challenge');
    if (param(q, 'code_challenge_method') !== 'S256' || !challenge || !CHALLENGE.test(challenge)) {
      throw new PageError('A PKCE code_challenge with code_challenge_method=S256 is required.');
    }
    const redirectUri = param(q, 'redirect_uri');
    if (!redirectUri || !config.allowedRedirectUris.includes(redirectUri)) throw new PageError('This redirect_uri is not allowed.');
    const resource = param(q, 'resource') ?? config.resource;
    if (resource !== config.resource) throw new PageError('This resource is not served here.');
    const state = param(q, 'state');
    if (state !== undefined && state.length > MAX_STATE_LENGTH) throw new PageError('The state parameter is too long.');

    const client = await resolveClient(request, clientId);
    if (!client.redirectUris.includes(redirectUri)) throw new PageError('This redirect_uri is not registered for the app.');

    const nonce = newSecret('');
    const tx = signTx(scope, {
      ph: 'authorize', cid: clientId, cn: client.clientName, ru: redirectUri, cc: challenge,
      ...(state !== undefined ? { st: state } : {}), rs: resource, n: nonce,
    });
    reply.setCookie(cookieName, nonce, { ...cookieOptions, maxAge: TX_COOKIE_MAX_AGE_S });
    return redirect(reply, deps.google.client.getIdentityConsentUrl(callbackUrl, tx));
  }));

  // Identity only: look up an existing user by Google id. Never create, link or update a user,
  // never match by email, and REGISTRATION_MODE does not apply.
  scope.get('/oauth/google/callback', handle(async (request, reply) => {
    const q = request.query;
    const tx = readTx(scope, param(q, 'state'), 'authorize');
    const nonce = request.cookies[cookieName];
    if (!tx || !nonce || !safeEqual(nonce, tx.n)) throw new PageError(EXPIRED);
    if (param(q, 'error') !== undefined) throw new PageError(GOOGLE_FAILED);
    const code = param(q, 'code');
    if (!code) throw new PageError(GOOGLE_FAILED);

    let googleUserId: string;
    try {
      ({ googleUserId } = await deps.google.client.exchangeIdentityCode(code, callbackUrl));
    } catch (err) {
      // The Google client's own errors carry no code, token or email; of anything else, only the name.
      const unusable = err instanceof GoogleApiError;
      const reason = unusable || err instanceof GoogleAuthError ? err.message : undefined;
      request.log.warn({ errName: err instanceof Error ? err.name : typeof err, reason }, 'google identity exchange failed');
      throw unusable ? new PageError(GOOGLE_UNUSABLE, 502) : new PageError(GOOGLE_FAILED);
    }
    const user = await deps.repos.users.findByGoogleId(googleUserId);
    if (!user) throw new PageError(NOT_LINKED, 403);

    const consentTx = signTx(scope, { ...tx, ph: 'consent', uid: user.id, em: user.email });
    return sendPage(reply, 200, renderConsentPage({
      clientName: tx.cn,
      clientHost: clientHostOf(tx),
      email: user.email,
      tx: consentTx,
      csrf: csrfFor(deps.config.jwtSecret, tx.n),
    }));
  }));

  // Never auto-approved: a code is issued only on an explicit Approve from the browser that started.
  scope.post('/oauth/consent', handle(async (request, reply) => {
    const body = request.body;
    const tx = readTx(scope, param(body, 'tx'), 'consent');
    const nonce = request.cookies[cookieName];
    const csrf = param(body, 'csrf');
    if (!tx || !tx.uid || !nonce || !csrf || !safeEqual(nonce, tx.n) || !safeEqual(csrf, csrfFor(deps.config.jwtSecret, nonce))) {
      throw new PageError(EXPIRED);
    }
    // The tx is signed with JWT_SECRET, which outlives a change to the allowlist.
    if (!config.allowedRedirectUris.includes(tx.ru)) throw new PageError('This redirect_uri is no longer allowed.');
    const decision = param(body, 'decision');
    if (decision !== 'approve' && decision !== 'deny') throw new PageError('Choose Approve or Deny.');

    const target = new URL(tx.ru);
    if (decision === 'approve') {
      const code = newSecret('');
      await deps.repos.oauth.createAuthCode({
        codeHash: sha256Hex(code),
        userId: tx.uid,
        clientId: tx.cid,
        clientName: tx.cn,
        codeChallenge: tx.cc,
        redirectUri: tx.ru,
        resource: tx.rs,
        expiresAt: new Date(deps.now() + CODE_TTL_MS),
      });
      target.searchParams.set('code', code);
    } else {
      target.searchParams.set('error', 'access_denied');
    }
    if (tx.st !== undefined) target.searchParams.set('state', tx.st);
    // RFC 9207: the issuer on success and error responses alike.
    target.searchParams.set('iss', config.publicUrl);
    reply.clearCookie(cookieName, cookieOptions);
    return redirect(reply, target.href);
  }));
}
