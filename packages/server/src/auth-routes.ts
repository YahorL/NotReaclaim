import type { FastifyInstance, FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import { ConflictError } from '@notreclaim/db';
import { GoogleApiError, GoogleAuthError } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { authCallbackQuerySchema, consentQuerySchema, registerSchema, loginSchema, setPasswordSchema, changeEmailSchema } from './schemas.js';
import { hashPassword, verifyPassword } from './auth/password.js';
import { normalizeEmail } from './auth/email.js';
import { ensureUserDefaults } from './auth/user-defaults.js';
import { signSession } from './auth/token.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { dataChanged } from './events.js';
import {
  cookieValues, createUsedNonces, googleStateCookieName, googleStateCookieOptions, googleStateCookieSecure, readGoogleState,
  signGoogleState, GOOGLE_STATE_TTL_S, type GoogleState,
} from './auth/google-state.js';
import { newSecret, safeEqual } from './crypto.js';


/** 403 denials shared by password registration and the Google callback. */
const DENIAL_MESSAGES = {
  email_unverified: 'Your Google email is not verified',
  invalid_invite: 'A valid invite code is required',
  registration_closed: 'Registration is closed',
  invalid_state: 'This Google sign-in expired or was not started in this browser. Start again.',
} as const;
type Denial = keyof typeof DENIAL_MESSAGES;

/**
 * For a Google callback without a code (400), or whose code could not be exchanged (400 when Google
 * refused it, 502 when Google could not be used); the web client gets the code, not the status.
 */
const GOOGLE_REFUSAL_MESSAGES = {
  access_denied: 'Google sign-in was cancelled',
  google_error: 'Google did not complete the sign-in',
} as const;
type GoogleRefusal = keyof typeof GOOGLE_REFUSAL_MESSAGES;
/**
 * 409s, naming neither the other user nor its email: a link to a Google account another user
 * already holds (googleId is unique); a sign-in whose write the unique googleId / email refused
 * when no one holds the Google account by the time it looks again (a retry resolves it); and a
 * sign-in whose verified email belongs to an account it may not link by email (one with a
 * password, or already linked to another Google account).
 */
const LINK_REFUSAL_MESSAGES = {
  google_already_linked: 'That Google account is already linked to another NotReclaim account',
  google_sign_in_conflict: 'That account changed while the sign-in ran. Try again.',
  google_email_taken: 'An account with this email already exists. Sign in to it the usual way, then connect Google from Settings.',
} as const;
type LinkRefusal = keyof typeof LINK_REFUSAL_MESSAGES;
const CALLBACK_MESSAGES = { ...DENIAL_MESSAGES, ...GOOGLE_REFUSAL_MESSAGES, ...LINK_REFUSAL_MESSAGES };

export function registerAuthRoutes(app: FastifyInstance, deps: AppDeps): void {
  const guard = { onRequest: [app.authenticate] };

  /**
   * The invite gate for a brand-new account: in invite mode the code must be consumed for this
   * email; other modes need none. Callers check `closed` (and duplicates) first, so a refused
   * signup never burns a code.
   */
  const inviteAccepted = async (inviteCode: string | undefined, email: string): Promise<boolean> => {
    if (deps.config.registrationMode !== 'invite') return true;
    return inviteCode ? deps.repos.invites.tryConsume(inviteCode, email, new Date(deps.now())) : false;
  };

  registerGoogleSignIn(app, deps, inviteAccepted);

  app.get('/auth/google/status', guard, async (request) => {
    const user = await deps.repos.users.findById(request.userId);
    return {
      connected: isGoogleConnected(user),
      brokenAt: user?.googleAuthBrokenAt?.toISOString() ?? null,
      // Google could not be used lately (plans are made without it; changes wait): distinct from a
      // broken connection, which needs the user to reconnect.
      unreachableSince: unreachableSinceIso(deps, request.userId),
    };
  });

  app.post('/auth/register', async (request, reply) => {
    const body = registerSchema.parse(request.body);
    const email = normalizeEmail(body.email);
    const deny = (code: Denial) => reply.code(403).send({ code, message: DENIAL_MESSAGES[code] });

    if (deps.config.registrationMode === 'closed') return deny('registration_closed');
    // Check duplicate before consuming an invite, so a dup doesn't burn a code.
    if (await deps.repos.users.findByEmail(email)) {
      return reply.code(409).send({ code: 'email_taken', message: 'That email is already registered' });
    }
    if (!(await inviteAccepted(body.inviteCode, email))) return deny('invalid_invite');

    const passwordHash = await hashPassword(body.password);
    const user = await deps.repos.users.create({ email, passwordHash });
    await ensureUserDefaults(deps.repos.settings, user.id);

    return { token: signSession(app, user.id), userId: user.id };
  });

  app.post('/auth/login', async (request, reply) => {
    const body = loginSchema.parse(request.body);
    const email = normalizeEmail(body.email);
    const invalid = () => reply.code(401).send({ code: 'invalid_credentials', message: 'Invalid email or password' });

    const user = await deps.repos.users.findByEmail(email);
    if (!user || !user.passwordHash) return invalid();
    if (!(await verifyPassword(user.passwordHash, body.password))) return invalid();
    return { token: signSession(app, user.id), userId: user.id };
  });

  app.post('/auth/set-password', guard, async (request, reply) => {
    const { password } = setPasswordSchema.parse(request.body);
    await deps.repos.users.update(request.userId, { passwordHash: await hashPassword(password) });
    return reply.code(204).send();
  });

  app.patch('/auth/email', guard, async (request) => {
    const { email } = changeEmailSchema.parse(request.body);
    const user = await deps.repos.users.update(request.userId, { email: normalizeEmail(email) });
    return { id: user.id, email: user.email };
  });
}

type InviteGate = (inviteCode: string | undefined, email: string) => Promise<boolean>;

/**
 * The web Google sign-in: the two starts (`/auth/google` to sign in or up, `/auth/google/link` to
 * link the signed-in user) and the callback both end at. Each start sets a fresh nonce in a
 * cookie and signs it into the state (auth/google-state.ts); the callback refuses a state whose
 * nonce is not the browser's. In its own scope for the cookie plugin, which the MCP surface also
 * registers in its own scope.
 */
function registerGoogleSignIn(app: FastifyInstance, deps: AppDeps, inviteAccepted: InviteGate): void {
  const secure = googleStateCookieSecure(deps.config.googleRedirectUri);
  const cookieName = googleStateCookieName(secure);
  const cookieOptions = googleStateCookieOptions(secure);
  const usedNonces = createUsedNonces();

  app.register(async (scope) => {
    await scope.register(cookie);
    const guard = { onRequest: [scope.authenticate] };

    /** A consent URL whose state carries a new nonce, also set as the cookie on this reply. */
    const consentUrl = (reply: FastifyReply, stateFor: (n: string) => GoogleState): { url: string } => {
      const n = newSecret('');
      reply.setCookie(cookieName, n, { ...cookieOptions, maxAge: GOOGLE_STATE_TTL_S });
      return { url: deps.google.client.getConsentUrl(deps.config.googleRedirectUri, signGoogleState(scope, stateFor(n))) };
    };

    scope.get('/auth/google', async (request, reply) => {
      const { invite } = consentQuerySchema.parse(request.query);
      return consentUrl(reply, (n) => ({ purpose: 'login', n, ...(invite ? { inviteCode: invite } : {}) }));
    });

    scope.get('/auth/google/link', guard, async (request, reply) =>
      consentUrl(reply, (n) => ({ purpose: 'link', n, userId: request.userId })));

    scope.get('/auth/google/callback', async (request, reply) => {
      // The flow ends here whatever the outcome, so the nonce cookie goes. More than one cookie of
      // the name means one was planted (google-state.ts): trust none of them.
      const nonces = cookieValues(request.headers.cookie, cookieName);
      if (nonces.length > 0) reply.clearCookie(cookieName, cookieOptions);
      const nonce = nonces.length === 1 ? nonces[0] : undefined;
      const { code, state: rawState, error } = authCallbackQuerySchema.parse(request.query);
      /** To the web client's error page when there is one; else JSON with `status`. */
      const deny = (denial: Denial | GoogleRefusal | LinkRefusal, status = 403) => {
        if (deps.config.webClientUrl) {
          return reply.redirect(`${deps.config.webClientUrl}/auth/callback#error=${encodeURIComponent(denial)}`, 302);
        }
        return reply.code(status).send({ code: denial, message: CALLBACK_MESSAGES[denial] });
      };
      // Google sent no code: the user cancelled at Google (access_denied) or Google refused. Nothing
      // to exchange, so the state does not matter; JSON clients keep the 400 they got before.
      if (error !== undefined || !code) return deny(error === 'access_denied' ? 'access_denied' : 'google_error', 400);
      // Checked before the code is exchanged: a code from a flow this browser did not start is
      // never spent, linked or signed in with.
      const state = readGoogleState(scope, rawState);
      if (!state || nonce === undefined || !safeEqual(nonce, state.n) || !usedNonces.consume(state.n, deps.now())) {
        return deny('invalid_state');
      }
      let exchanged: Awaited<ReturnType<typeof deps.google.tokens.exchangeCodeForLink>>;
      try {
        exchanged = await deps.google.tokens.exchangeCodeForLink(code, deps.config.googleRedirectUri);
      } catch (err) {
        const unusable = err instanceof GoogleApiError;
        if (!unusable && !(err instanceof GoogleAuthError)) throw err;
        // Safe to log whole: these carry no code, token or email (GoogleClient.exchangeCode).
        request.log.warn({ err }, 'google sign-in: code exchange failed');
        return deny('google_error', unusable ? 502 : 400);
      }
      const { email: googleEmail, emailVerified, googleUserId, encryptedRefreshToken } = exchanged;
      const email = normalizeEmail(googleEmail);
      /**
       * Stores this grant (the Google id and its refresh token) on `userId`. With `expect` it is a
       * sign-in's compare-and-set (`setGoogleLink`): it writes only while the row still matches,
       * and answers false otherwise, so a sign-in never moves a link nor undoes a re-link that
       * landed after its lookup. Without it, the signed-in user's own link from Settings, which may
       * replace their previous Google account.
       *
       * A fresh grant always heals a broken connection — clear the flag, and announce it only
       * when it was actually set so clients don't see a status event on every ordinary link.
       * The clear is the same conditional write the token service uses, so a concurrent refresh
       * or a second callback can't announce the recovery twice.
       */
      const link = async (userId: string, expect?: { googleId: string | null; passwordless?: boolean; email?: string }): Promise<boolean> => {
        const grant = { googleId: googleUserId, googleRefreshToken: encryptedRefreshToken };
        if (expect) {
          if (!(await deps.repos.users.setGoogleLink(userId, grant, expect))) return false;
        } else {
          await deps.repos.users.update(userId, grant);
        }
        if (await deps.repos.users.setGoogleAuthBroken(userId, null)) {
          deps.events.emit({ type: 'google.status', userId, broken: false });
        }
        // Any link can flip `connected` (false → true), which google.status doesn't cover.
        deps.events.emit(dataChanged(userId, 'googleStatus'));
        return true;
      };

      const finish = (userId: string) => {
        const token = signSession(scope, userId);
        if (deps.config.webClientUrl) {
          const fragment = `token=${encodeURIComponent(token)}&userId=${encodeURIComponent(userId)}`;
          return reply.redirect(`${deps.config.webClientUrl}/auth/callback#${fragment}`, 302);
        }
        return reply.send({ token, userId });
      };

      // Authenticated linking flow. A Google account another user holds is refused, never moved:
      // checked first, and the unique googleId catches a link that landed after the check.
      if (state.purpose === 'link') {
        const holder = await deps.repos.users.findByGoogleId(googleUserId);
        if (holder && holder.id !== state.userId) return deny('google_already_linked', 409);
        try {
          await link(state.userId);
        } catch (err) {
          if (err instanceof ConflictError) return deny('google_already_linked', 409);
          throw err;
        }
        return finish(state.userId);
      }
      // Branch 1: known google account → login. Only the token is refreshed, and only while the
      // user still holds this Google id (a re-link from Settings in between is not undone).
      const byGoogle = await deps.repos.users.findByGoogleId(googleUserId);
      if (byGoogle) {
        return (await link(byGoogle.id, { googleId: googleUserId })) ? finish(byGoogle.id) : deny('google_sign_in_conflict', 409);
      }
      /**
       * A sign-in that raced another callback for this Google account — from another browser or
       * device (one browser cannot race itself: one nonce cookie per browser, each state used
       * once): its lookups missed what the other wrote, and the unique googleId / email refused
       * its own write, or the shared invite was already spent. Whoever holds the Google account
       * now is who branch 1 would sign in, so sign them in (making sure of their defaults: the
       * winner may still be between its create and its defaults); with no one, refuse with
       * `fallback`.
       */
      const signInRaceWinner = async (fallback: Denial | LinkRefusal, status: number) => {
        const holder = await deps.repos.users.findByGoogleId(googleUserId);
        if (!holder) return deny(fallback, status);
        if (!(await link(holder.id, { googleId: googleUserId }))) return deny('google_sign_in_conflict', 409);
        await ensureUserDefaults(deps.repos.settings, holder.id);
        return finish(holder.id);
      };
      // Beyond here we link/create from the asserted email — only trust a Google-verified one.
      if (!emailVerified) return deny('email_unverified');
      // Branch 2: known email → link, ONLY to an account with no password and no Google link yet
      // (an admin `create-user --google-only` account; owner decision 2026-12-19). NotReclaim never
      // verifies the email an account registered or changed to, so linking a password account by
      // email would hand the address owner's Google id and calendar token to whoever set that
      // password. And a sign-in never moves a link: that is Settings' job, signed in. The link is
      // a compare-and-set on both conditions (and on the email it matched), so a refused one
      // changes nothing.
      // INVARIANT: a row with no password and no Google link is only ever an admin-made
      // `--google-only` account nobody has signed into (see users.setGoogleLink). A future
      // "disconnect Google" / "remove password" feature must keep a password or end the account's
      // sessions, or this branch hands that account to whoever owns the email's Google account.
      const byEmail = await deps.repos.users.findByEmail(email);
      if (byEmail) {
        if (byEmail.passwordHash != null || byEmail.googleId != null) return signInRaceWinner('google_email_taken', 409);
        let linked: boolean;
        try {
          linked = await link(byEmail.id, { googleId: null, passwordless: true, email: byEmail.email });
        } catch (err) {
          if (err instanceof ConflictError) return signInRaceWinner('google_sign_in_conflict', 409);
          throw err;
        }
        return linked ? finish(byEmail.id) : signInRaceWinner('google_email_taken', 409);
      }
      // Branch 3: new email → gated registration.
      if (deps.config.registrationMode === 'closed') return deny('registration_closed');
      if (!(await inviteAccepted(state.inviteCode, email))) return signInRaceWinner('invalid_invite', 403);
      // Created already holding the Google id, so a refused create leaves no user without it.
      let created;
      try {
        created = await deps.repos.users.create({ email, googleId: googleUserId });
      } catch (err) {
        if (err instanceof ConflictError) return signInRaceWinner('google_sign_in_conflict', 409);
        throw err;
      }
      if (!(await link(created.id, { googleId: googleUserId }))) return deny('google_sign_in_conflict', 409);
      await ensureUserDefaults(deps.repos.settings, created.id);
      return finish(created.id);
    });
  });
}

function unreachableSinceIso(deps: AppDeps, userId: string): string | null {
  const since = deps.googleReachability?.unreachableSince(userId) ?? null;
  return since == null ? null : new Date(since).toISOString();
}
