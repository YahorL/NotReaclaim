import { describe, it, expect, vi } from 'vitest';
import { Writable } from 'node:stream';
import { GoogleApiError, GoogleAuthError, GoogleNetworkError, GoogleTimeoutError } from '@notreclaim/google';
import { buildTestApp, googleCallback, GOOGLE_STATE_COOKIE, startGoogleFlow, tokenFor } from './fakes.js';

describe('auth', () => {
  it('returns a consent URL', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/auth/google' });
    expect(res.statusCode).toBe(200);
    expect(res.json().url).toContain('consent.example');
  });

  it('callback logs in an existing google user (branch 1)', async () => {
    const { app } = buildTestApp(); // default seed: u1 with googleId g-1
    const res = await googleCallback(app, await startGoogleFlow(app));
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u1');
  });

  // Branch 2 (owner decision 2026-12-19, "only passwordless accounts"): a password
  // on an account does not show that its owner proved the address (accounts registered before
  // 2026-12-22 could take any), so a sign-in links by email only to an account with no password
  // and no Google link yet — else whoever pre-registered a victim's address would collect their
  // Google id and calendar token on first sign-in.
  describe('Google sign-in to an account found by email (branch 2)', () => {
    const user = (over: Record<string, unknown>) => ({
      id: 'u5', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: null, googleRefreshToken: null,
      googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
    });
    const WEB = 'http://localhost:5173';

    it('refuses an account that has a password: nothing linked, no token stored, no session', async () => {
      const ctx = buildTestApp({ webClientUrl: WEB, registrationMode: 'closed', users: [user({ passwordHash: 'h' })] as never });
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_email_taken`);
      expect(await ctx.users.findById('u5')).toMatchObject({ googleId: null, googleRefreshToken: null });
      expect(ctx.emitted).toEqual([]);
    });

    it('answers JSON clients 409 google_email_taken, naming no user', async () => {
      const ctx = buildTestApp({ users: [user({ passwordHash: 'h' })] as never });
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'google_email_taken' });
      expect(res.body).not.toContain('u5');
      expect(res.body).not.toContain('token');
    });

    it('links and signs in a passwordless account with no Google link (admin create-user --google-only)', async () => {
      // What `admin create-user --email a@example.com --google-only` stores: no password, no Google id.
      const ctx = buildTestApp({ registrationMode: 'closed', users: [user({})] as never });
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.statusCode).toBe(200);
      expect(res.json().userId).toBe('u5');
      expect(await ctx.users.findById('u5')).toMatchObject({ googleId: 'g-1', googleRefreshToken: 'enc' });
      // The next sign-in finds it by its Google id (branch 1).
      const again = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(again.json().userId).toBe('u5');
    });

    it('refuses a passwordless account already linked to another Google account, leaving that link alone', async () => {
      const ctx = buildTestApp({ webClientUrl: WEB, users: [user({ googleId: 'g-other', googleRefreshToken: 'enc-other' })] as never });
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_email_taken`);
      expect(await ctx.users.findById('u5')).toMatchObject({ googleId: 'g-other', googleRefreshToken: 'enc-other' });
    });

    it('refuses when a password was set between the lookup and the link (the link is conditional)', async () => {
      const ctx = buildTestApp({ webClientUrl: WEB, users: [user({ passwordHash: 'h' })] as never });
      vi.spyOn(ctx.users, 'findByEmail').mockResolvedValueOnce(user({}) as never); // the stale, passwordless read
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_email_taken`);
      expect((await ctx.users.findById('u5'))?.googleId).toBeNull();
    });

    it('refuses when the account\'s email changed between the lookup and the link', async () => {
      const ctx = buildTestApp({ webClientUrl: WEB, users: [user({ email: 'someone-else@example.com' })] as never });
      vi.spyOn(ctx.users, 'findByEmail').mockResolvedValueOnce(user({}) as never); // the stale read, old email
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
      expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_email_taken`);
      expect((await ctx.users.findById('u5'))?.googleId).toBeNull();
    });
  });

  it('branch 1 refreshes only the token, and refuses if the holder re-linked another Google account meanwhile', async () => {
    const WEB = 'http://localhost:5173';
    const ctx = buildTestApp({ webClientUrl: WEB });
    // u1 held g-1 when branch 1 looked; it has since linked g-2 from Settings.
    const stale = await ctx.users.findById('u1');
    await ctx.users.update('u1', { googleId: 'g-2', googleRefreshToken: 'enc-g2' });
    vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValue(stale);
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_sign_in_conflict`);
    expect(await ctx.users.findById('u1')).toMatchObject({ googleId: 'g-2', googleRefreshToken: 'enc-g2' });
  });

  it('callback refuses to link or create on an UNVERIFIED google email', async () => {
    const ctx = buildTestApp({
      googleEmailVerified: false,
      users: [{ id: 'u5', email: 'a@example.com', passwordHash: 'h', isAdmin: false, googleId: null, googleRefreshToken: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never],
    });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(403);
    expect((await ctx.users.findById('u5'))?.googleId).toBeNull(); // NOT linked
  });

  it('callback rejects a brand-new google email when registration is closed (branch 3)', async () => {
    const ctx = buildTestApp({ registrationMode: 'closed', users: [] });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(403);
  });

  it('callback creates a new account from google in open mode (branch 3)', async () => {
    const ctx = buildTestApp({ registrationMode: 'open', users: [] });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(200);
    expect(await ctx.users.findByEmail('a@example.com')).not.toBeNull();
    expect(await ctx.settings.getByUserId(res.json().userId)).not.toBeNull();
  });

  it('/auth/google/link requires auth and embeds a state', async () => {
    const ctx = buildTestApp();
    const unauth = await ctx.app.inject({ method: 'GET', url: '/auth/google/link' });
    expect(unauth.statusCode).toBe(401);
    const token = await tokenFor(ctx.app, 'u1');
    const ok = await ctx.app.inject({ method: 'GET', url: '/auth/google/link', headers: { authorization: `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(typeof ok.json().url).toBe('string');
  });

  it('/auth/google/status reports a connected, healthy account', async () => {
    const ctx = buildTestApp(); // default seed: u1 with a refresh token
    const token = await tokenFor(ctx.app, 'u1');
    const res = await ctx.app.inject({ method: 'GET', url: '/auth/google/status', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ connected: true, brokenAt: null, unreachableSince: null });
  });

  it('/auth/google/status reports a disconnected account and a broken one', async () => {
    const off = buildTestApp({ users: [{ id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: null, googleRefreshToken: null, googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never] });
    const offRes = await off.app.inject({ method: 'GET', url: '/auth/google/status', headers: { authorization: `Bearer ${await tokenFor(off.app, 'u1')}` } });
    expect(offRes.json()).toEqual({ connected: false, brokenAt: null, unreachableSince: null });

    const brokenAt = new Date('2026-08-24T10:00:00.000Z');
    const broken = buildTestApp({ users: [{ id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'enc', googleAuthBrokenAt: brokenAt, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never] });
    const brokenRes = await broken.app.inject({ method: 'GET', url: '/auth/google/status', headers: { authorization: `Bearer ${await tokenFor(broken.app, 'u1')}` } });
    expect(brokenRes.json()).toEqual({ connected: true, brokenAt: brokenAt.toISOString(), unreachableSince: null });
  });

  it('/auth/google/status reports since when Google could not be used (distinct from a broken connection)', async () => {
    const since = Date.parse('2026-11-29T08:10:00.000Z');
    const ctx = buildTestApp({ googleReachability: { unreachableSince: (userId) => (userId === 'u1' ? since : null) } });
    const res = await ctx.app.inject({ method: 'GET', url: '/auth/google/status', headers: { authorization: `Bearer ${await tokenFor(ctx.app, 'u1')}` } });
    expect(res.json()).toEqual({ connected: true, brokenAt: null, unreachableSince: new Date(since).toISOString() });
  });

  it('/auth/google/status requires auth', async () => {
    const { app } = buildTestApp();
    expect((await app.inject({ method: 'GET', url: '/auth/google/status' })).statusCode).toBe(401);
  });

  describe('linking a Google account another user already holds', () => {
    // u2 is signed in and links; the fake Google answers g-1, which u1 holds.
    const holder = { id: 'u1', email: 'holder@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'enc-u1', googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) };
    const linker = { id: 'u2', email: 'linker@example.com', passwordHash: 'h', isAdmin: false, googleId: null, googleRefreshToken: null, googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) };
    const build = (webClientUrl?: string) => buildTestApp({ users: [holder, linker] as never, webClientUrl });

    async function expectNothingWritten(ctx: ReturnType<typeof build>) {
      expect(await ctx.users.findById('u1')).toEqual(holder);
      expect(await ctx.users.findById('u2')).toEqual(linker);
      expect(ctx.emitted).toEqual([]);
    }

    it('redirects the signed-in user to the web client with error=google_already_linked, writing nothing', async () => {
      const ctx = build('http://localhost:5173');
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u2') }));
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('http://localhost:5173/auth/callback#error=google_already_linked');
      await expectNothingWritten(ctx);
    });

    it('answers 409 JSON without a web client, naming neither the holder nor its email', async () => {
      const ctx = build();
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u2') }));
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ code: 'google_already_linked' });
      expect(res.body).not.toContain('u1');
      expect(res.body).not.toContain('holder@example.com');
      await expectNothingWritten(ctx);
    });

    it('gives the same refusal when the account is taken between the check and the write (unique violation)', async () => {
      const ctx = build('http://localhost:5173');
      // The pre-check misses (another link landed after it), so the write itself hits the unique googleId.
      vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValueOnce(null);
      const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u2') }));
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('http://localhost:5173/auth/callback#error=google_already_linked');
      await expectNothingWritten(ctx);
    });
  });

  // Two sign-in callbacks for the same Google account at once — from two browsers or devices: one
  // browser cannot race itself (one nonce cookie per browser, each state used once). The lookups
  // of one can miss what the other is writing, and the unique googleId / email then refuses the
  // write. The loser signs in whoever now holds the Google account (the winner's outcome), else
  // asks for a retry; it never answers raw 409 JSON or leaves a half-made user.
  describe('Google sign-in racing a concurrent callback from another device', () => {
    const row = (id: string, email: string, googleId: string | null) => ({
      id, email, passwordHash: null, isAdmin: false, googleId, googleRefreshToken: googleId ? `enc-${id}` : null,
      googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
    });
    const WEB = 'http://localhost:5173';
    const signedInAs = (location: string) => new URLSearchParams(new URL(location).hash.slice(1)).get('userId');

    describe('known email, Google id linked elsewhere in the meantime (branch 2)', () => {
      // u5 (passwordless, unlinked) owns the email; u7 got g-1 (the Google account signing in)
      // after branch 1 looked, so the conditional link to u5 hits the unique googleId.
      const build = () => buildTestApp({ webClientUrl: WEB, users: [row('u5', 'a@example.com', null), row('u7', 'other@example.com', 'g-1')] as never });

      it('signs in the user who now holds the Google account, leaving the email account unlinked', async () => {
        const ctx = build();
        vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValueOnce(null); // branch 1 missed it
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
        expect(res.statusCode).toBe(302);
        expect(signedInAs(res.headers.location as string)).toBe('u7');
        expect((await ctx.users.findById('u5'))?.googleId).toBeNull();
        expect((await ctx.users.findById('u7'))?.googleRefreshToken).toBe('enc'); // this grant, as branch 1 stores it
      });

      it('asks for a retry, naming no one, when nobody holds it any more by the time it looks again', async () => {
        const ctx = build();
        vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValue(null);
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_sign_in_conflict`);
        expect((await ctx.users.findById('u5'))?.googleId).toBeNull();
      });

      it('answers JSON clients 409 google_sign_in_conflict without naming the holder', async () => {
        const ctx = buildTestApp({ users: [row('u5', 'a@example.com', null), row('u7', 'other@example.com', 'g-1')] as never });
        vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValue(null);
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: 'google_sign_in_conflict' });
        expect(res.body).not.toContain('u7');
        expect(res.body).not.toContain('other@example.com');
      });
    });

    describe('new account created by the concurrent callback first (branch 3)', () => {
      it('signs in the account the other callback created, creating no second user', async () => {
        // The winner already made u1 (a@example.com, g-1); this callback's lookups ran before that.
        const ctx = buildTestApp({ webClientUrl: WEB, registrationMode: 'open', users: [row('u1', 'a@example.com', 'g-1')] as never });
        vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValueOnce(null);
        vi.spyOn(ctx.users, 'findByEmail').mockResolvedValueOnce(null);
        const create = vi.spyOn(ctx.users, 'create');
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
        expect(res.statusCode).toBe(302);
        expect(signedInAs(res.headers.location as string)).toBe('u1');
        expect(create).toHaveBeenCalledTimes(1); // it did try, and the unique columns refused it
        expect(await ctx.users.findById('u2')).toBeNull();
        // The winner may still be between its create and its defaults: the loser makes sure of them.
        expect(await ctx.settings.getByUserId('u1')).not.toBeNull();
      });

      it('two callbacks really in flight together end signed in to one and the same new account', async () => {
        let open!: () => void;
        const barrier = new Promise<void>((r) => { open = r; });
        let arrived = 0;
        const ctx = buildTestApp({
          webClientUrl: WEB, registrationMode: 'open', users: [],
          exchangeGate: async () => { if (++arrived === 2) open(); await barrier; },
        });
        const create = vi.spyOn(ctx.users, 'create');
        const first = await startGoogleFlow(ctx.app);
        const second = await startGoogleFlow(ctx.app);
        const [a, b] = await Promise.all([googleCallback(ctx.app, first, 'abc'), googleCallback(ctx.app, second, 'def')]);
        expect(create).toHaveBeenCalledTimes(2); // both got past the lookups: the race really ran
        expect([a.statusCode, b.statusCode]).toEqual([302, 302]);
        const ids = [signedInAs(a.headers.location as string), signedInAs(b.headers.location as string)];
        expect(ids[0]).toBe(ids[1]);
        const user = await ctx.users.findByEmail('a@example.com');
        expect(user?.id).toBe(ids[0]);
        expect(user?.googleId).toBe('g-1');
        expect(await ctx.users.findById('u2')).toBeNull(); // one user, not one each
        expect(await ctx.settings.getByUserId(user!.id)).not.toBeNull();
      });

      it('asks for a retry, creating nothing, when the email was taken by an account without this Google id', async () => {
        // A password registration for the same address landed between the lookup and the create.
        const ctx = buildTestApp({ webClientUrl: WEB, registrationMode: 'open', users: [{ ...row('u1', 'a@example.com', null), passwordHash: 'h' }] as never });
        vi.spyOn(ctx.users, 'findByEmail').mockResolvedValueOnce(null);
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe(`${WEB}/auth/callback#error=google_sign_in_conflict`);
        expect(await ctx.users.findById('u2')).toBeNull();
        expect((await ctx.users.findById('u1'))?.googleId).toBeNull();
      });

      it('in invite mode, the callback whose shared invite was already spent signs in the account the other created', async () => {
        const ctx = buildTestApp({ webClientUrl: WEB, registrationMode: 'invite', validInvites: [], users: [row('u1', 'a@example.com', 'g-1')] as never });
        vi.spyOn(ctx.users, 'findByGoogleId').mockResolvedValueOnce(null);
        vi.spyOn(ctx.users, 'findByEmail').mockResolvedValueOnce(null);
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { invite: 'SPENT' }));
        expect(res.statusCode).toBe(302);
        expect(signedInAs(res.headers.location as string)).toBe('u1');
      });

      it('in invite mode, a spent invite with no account behind the Google id is still refused', async () => {
        const ctx = buildTestApp({ webClientUrl: WEB, registrationMode: 'invite', validInvites: [], users: [] });
        const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { invite: 'SPENT' }));
        expect(res.headers.location).toBe(`${WEB}/auth/callback#error=invalid_invite`);
      });
    });
  });

  it('linking the Google account the signed-in user already has stays a success', async () => {
    const ctx = buildTestApp(); // default seed: u1 holds g-1, which the fake Google answers
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u1') }));
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u1');
    expect((await ctx.users.findById('u1'))?.googleId).toBe('g-1');
  });

  it('linking a google account clears a broken flag and announces the recovery', async () => {
    const ctx = buildTestApp({
      users: [{ id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'stale', googleAuthBrokenAt: new Date('2026-08-24T10:00:00.000Z'), autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never],
    });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(200);
    expect((await ctx.users.findById('u1'))?.googleAuthBrokenAt).toBeNull();
    expect(ctx.emitted).toContainEqual({ type: 'google.status', userId: 'u1', broken: false });
  });

  it('announces the recovery once when two link callbacks land together', async () => {
    // Both handlers read the broken user before either clears it, so a snapshot-driven emit
    // fires twice; the conditional write is what makes the announcement single.
    let open!: () => void;
    const barrier = new Promise<void>((r) => { open = r; });
    let arrived = 0;
    const ctx = buildTestApp({
      users: [{ id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'stale', googleAuthBrokenAt: new Date('2026-08-24T10:00:00.000Z'), autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never],
      exchangeGate: async () => { if (++arrived === 2) open(); await barrier; },
    });
    const first = await startGoogleFlow(ctx.app);
    const second = await startGoogleFlow(ctx.app);
    await Promise.all([
      googleCallback(ctx.app, first, 'abc'),
      googleCallback(ctx.app, second, 'def'),
    ]);

    expect(ctx.emitted.filter((e) => e.type === 'google.status')).toEqual([
      { type: 'google.status', userId: 'u1', broken: false },
    ]);
    expect((await ctx.users.findById('u1'))?.googleAuthBrokenAt).toBeNull();
  });

  it('linking a healthy google account announces nothing', async () => {
    const ctx = buildTestApp(); // default seed: healthy u1
    await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(ctx.emitted.filter((e) => e.type === 'google.status')).toEqual([]);
  });

  it('callback without a code is a 400', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/auth/google/callback' });
    expect(res.statusCode).toBe(400);
  });

  it('a protected route rejects a missing token with 401', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/tasks' });
    expect(res.statusCode).toBe(401);
  });

  it('a protected route accepts a valid token', async () => {
    const { app } = buildTestApp();
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('callback redirects to the web client with token in the fragment when WEB_CLIENT_URL is set', async () => {
    const { app } = buildTestApp({ webClientUrl: 'http://localhost:5173' });
    const res = await googleCallback(app, await startGoogleFlow(app));
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith('http://localhost:5173/auth/callback#')).toBe(true);
    expect(loc).toContain('userId=u1');
    expect(loc).toContain('token=');
    const params = new URLSearchParams(new URL(loc).hash.slice(1));
    const decoded = app.jwt.verify<{ sub?: string }>(params.get('token') as string);
    expect(decoded.sub).toBe('u1');
  });

  it('a refused callback redirects to the web client with the error in the fragment when WEB_CLIENT_URL is set', async () => {
    const { app } = buildTestApp({ webClientUrl: 'http://localhost:5173', registrationMode: 'closed', users: [] });
    const res = await googleCallback(app, await startGoogleFlow(app));
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('http://localhost:5173/auth/callback#error=registration_closed');
    expect(res.body).toBe('');
  });

  it('rejects a malformed token and a token without a sub with 401', async () => {
    const { app } = buildTestApp();
    await app.ready();
    const garbage = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: 'Bearer not-a-jwt' } });
    expect(garbage.statusCode).toBe(401);
    const noSub = app.jwt.sign({});
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${noSub}` } });
    expect(res.statusCode).toBe(401);
  });

  it.each([
    ['mt', { sub: 'u1', mt: {} }],
    ['aud', { sub: 'u1', aud: 'x' }],
    ['typ', { sub: 'u1', typ: 'x' }],
  ])('a JWT carrying %s is not a session', async (_claim, payload) => {
    const { app } = buildTestApp();
    await app.ready();
    const token = app.jwt.sign(payload);
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(401);
  });

  it('register is rejected in closed mode, even with an invite made for the address, which stays unspent', async () => {
    const { app, users, invites } = buildTestApp({ registrationMode: 'closed', users: [], validInvites: [{ code: 'GOOD', email: 'new@x.com' }] });
    const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'new@x.com', password: 'longenough1', inviteCode: 'GOOD' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ code: 'registration_closed', message: 'Registration is closed' });
    expect(invites.consumed).toEqual([]);
    expect(await users.findByEmail('new@x.com')).toBeNull();
  });

  it.each(['invite', 'open'] as const)('register with an invite made for the address creates a user and default settings, and returns a token (%s)', async (registrationMode) => {
    const { app, users, settings, invites } = buildTestApp({ registrationMode, users: [], validInvites: [{ code: 'GOOD', email: 'new@x.com' }] });
    const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'New@X.com', password: 'longenough1', inviteCode: 'GOOD' } });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json().token).toBe('string');
    const uid = res.json().userId;
    expect(await users.findByEmail('new@x.com')).toMatchObject({ id: uid }); // normalized
    expect(await settings.getByUserId(uid)).not.toBeNull();
    expect(invites.consumed).toEqual(['GOOD']);
  });

  // Nobody proves an address by typing it, so a password sign-up needs an invite an admin made for
  // that address (2026-12-22); Google sign-up proves the address itself.
  describe('register without an invite made for the address', () => {
    const register = (ctx: ReturnType<typeof buildTestApp>, inviteCode?: string, email = 'a@example.com') =>
      ctx.app.inject({ method: 'POST', url: '/auth/register', payload: { email, password: 'longenough1', ...(inviteCode ? { inviteCode } : {}) } });

    async function expectRefused(ctx: ReturnType<typeof buildTestApp>, res: Awaited<ReturnType<typeof register>>) {
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('bound_invite_required');
      expect(ctx.invites.consumed).toEqual([]);
      expect(await ctx.users.findByEmail('a@example.com')).toBeNull();
    }

    describe.each(['invite', 'open'] as const)('%s mode', (registrationMode) => {
      it('refuses a missing code and an unknown one', async () => {
        const ctx = buildTestApp({ registrationMode, users: [] });
        await expectRefused(ctx, await register(ctx));
        await expectRefused(ctx, await register(ctx, 'NOPE'));
      });

      it('refuses a code for another address without spending it', async () => {
        const ctx = buildTestApp({ registrationMode, users: [], validInvites: [{ code: 'THEIRS', email: 'invited@x.com' }] });
        await expectRefused(ctx, await register(ctx, 'THEIRS'));
        expect((await register(ctx, 'THEIRS', 'Invited@X.com')).statusCode).toBe(200);
      });

      it('refuses an expired code', async () => {
        const ctx = buildTestApp({ registrationMode, users: [], validInvites: [{ code: 'OLD', email: 'a@example.com', expiresAt: new Date(0) }] });
        await expectRefused(ctx, await register(ctx, 'OLD'));
      });
    });

    it('refuses an unbound code, which then still works for a Google sign-up', async () => {
      const ctx = buildTestApp({ registrationMode: 'invite', users: [], validInvites: ['ANYONE'] });
      await expectRefused(ctx, await register(ctx, 'ANYONE'));
      const google = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { invite: 'ANYONE' }));
      expect(google.statusCode).toBe(200);
      expect(ctx.invites.consumed).toEqual(['ANYONE']);
    });

    it('says what Google sign-up needs in this mode', async () => {
      const open = await register(buildTestApp({ registrationMode: 'open', users: [] }));
      expect(open.json().message).toBe('Signing up with a password needs a valid invite made for this email address. You can sign up with Google without one.');
      const invite = await register(buildTestApp({ registrationMode: 'invite', users: [] }));
      expect(invite.json().message).toBe('Signing up with a password needs a valid invite made for this email address. With Google you can also use an invite that is not tied to an address.');
    });

    it('two registrations at once on a single-use code create one account', async () => {
      const ctx = buildTestApp({ registrationMode: 'invite', users: [], validInvites: [{ code: 'ONCE', email: 'a@example.com' }] });
      const results = await Promise.all([register(ctx, 'ONCE'), register(ctx, 'ONCE')]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
      expect(ctx.invites.consumed).toEqual(['ONCE']);
    });
  });

  it('register rejects a duplicate email', async () => {
    const { app } = buildTestApp({ registrationMode: 'open', users: [{ id: 'u9', email: 'dup@x.com', passwordHash: null, isAdmin: false, googleId: null, googleRefreshToken: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never] });
    const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'dup@x.com', password: 'longenough1' } });
    expect(res.statusCode).toBe(409);
  });

  it('login succeeds with correct credentials and fails generically otherwise', async () => {
    // Register first so a passwordHash exists.
    const ctx = buildTestApp({ registrationMode: 'invite', users: [], validInvites: [{ code: 'LOG', email: 'log@x.com' }] });
    await ctx.app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'log@x.com', password: 'longenough1', inviteCode: 'LOG' } });

    const ok = await ctx.app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'log@x.com', password: 'longenough1' } });
    expect(ok.statusCode).toBe(200);
    expect(typeof ok.json().token).toBe('string');

    const wrong = await ctx.app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'log@x.com', password: 'nope' } });
    expect(wrong.statusCode).toBe(401);
    const missing = await ctx.app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'ghost@x.com', password: 'whatever' } });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().message).toBe(wrong.json().message); // no user enumeration
  });

  it('set-password lets a google-only user then log in with email+password', async () => {
    const ctx = buildTestApp({
      registrationMode: 'open',
      users: [{ id: 'u1', email: 'g@x.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'enc', autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0) } as never],
    });
    const token = await tokenFor(ctx.app, 'u1');
    const set = await ctx.app.inject({ method: 'POST', url: '/auth/set-password', headers: { authorization: `Bearer ${token}` }, payload: { password: 'brandnewpw1' } });
    expect(set.statusCode).toBe(204);
    const login = await ctx.app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'g@x.com', password: 'brandnewpw1' } });
    expect(login.statusCode).toBe(200);
  });

  it('set-password requires auth', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'POST', url: '/auth/set-password', payload: { password: 'longenough1' } });
    expect(res.statusCode).toBe(401);
  });

  it('has no route to change the account email (it took any address unverified)', async () => {
    const ctx = buildTestApp();
    const token = await tokenFor(ctx.app, 'u1');
    const res = await ctx.app.inject({ method: 'PATCH', url: '/auth/email', headers: { authorization: `Bearer ${token}` }, payload: { email: 'new@x.com' } });
    expect(res.statusCode).toBe(404);
    expect((await ctx.users.findById('u1'))?.email).toBe('a@example.com');
  });
});

describe('a Google callback whose code cannot be exchanged', () => {
  const WEB = 'http://localhost:5173';
  const refusal = { code: 'google_error', message: 'Google did not complete the sign-in' };
  const unreachable = { code: 'google_unreachable', message: 'Google could not be reached. Try again in a moment.' };
  const failures: Array<[string, Error, number, typeof refusal]> = [
    ['Google refused the code', new GoogleAuthError('Google refused the sign-in code (HTTP 400, invalid_grant)'), 400, refusal],
    ['Google did not answer in time', new GoogleTimeoutError(15_000), 502, unreachable],
    ['Google could not be reached', new GoogleNetworkError('ECONNREFUSED'), 502, unreachable],
    ['Google answered 503', new GoogleApiError(503, 'sign-in request failed'), 502, unreachable],
    ['Google answered 429', new GoogleApiError(429, 'sign-in request failed'), 502, unreachable],
  ];
  /** Runs one callback of a sign-in, or of a link by u1, whose exchange throws `error`. */
  async function run(error: Error, link: boolean, webClientUrl?: string) {
    const logs: string[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { logs.push(String(chunk)); done(); } });
    const ctx = buildTestApp({ webClientUrl, logStream, exchangeGate: async () => { throw error; } });
    const flow = await startGoogleFlow(ctx.app, link ? { token: await tokenFor(ctx.app, 'u1') } : {});
    const before = structuredClone(await ctx.users.findById('u1'));
    const res = await ctx.app.inject({
      method: 'GET', url: `/auth/google/callback?${new URLSearchParams({ code: 'SECRETCODE', state: flow.state })}`, headers: flow.cookie,
    });
    expect(await ctx.users.findById('u1')).toEqual(before);
    return { res, levels: logs.map((l) => (JSON.parse(l) as { level: number }).level), text: logs.join('') };
  }

  describe.each([['a sign-in', false], ['a link', true]] as const)('%s', (_flow, link) => {
    it.each(failures)('%s → the web client gets the code only; one warning, no server error', async (_label, error, _status, { code }) => {
      const { res, levels, text } = await run(error, link, WEB);
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`${WEB}/auth/callback#error=${code}`);
      expect(res.cookies.find((c) => c.name === GOOGLE_STATE_COOKIE)?.value).toBe(''); // the flow is over
      expect(levels.filter((l) => l >= 40)).toEqual([40]);
      expect(text).toContain(error.message);
      expect(text).not.toContain('SECRETCODE');
    });

    it.each(failures)('%s → a JSON client gets the code with its status', async (_label, error, status, body) => {
      const { res } = await run(error, link);
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual(body);
    });
  });

  it('an error of ours stays a logged 500', async () => {
    const { res, levels } = await run(new TypeError('a bug'), false, WEB);
    expect(res.statusCode).toBe(500);
    expect(levels).toContain(50);
  });
});
