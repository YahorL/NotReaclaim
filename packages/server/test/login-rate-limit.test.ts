import { describe, it, expect, beforeAll, vi } from 'vitest';
import { hash } from '@node-rs/argon2';
import type { User } from '@notreclaim/db';
import { buildTestApp, googleCallback, startGoogleFlow, tokenFor } from './fakes.js';

const PASSWORD = 'longenough1';
const MINUTE = 60_000;

let passwordHash: string;
// The cheapest argon2 cost (a hash carries its own): these tests check many passwords.
beforeAll(async () => { passwordHash = await hash(PASSWORD, { memoryCost: 8, timeCost: 1, parallelism: 1 }); });

function setup() {
  let t = Date.parse('2026-12-22T10:00:00Z');
  const user = (id: string, email: string, googleId: string | null) => ({
    id, email, passwordHash, isAdmin: false, googleId, googleRefreshToken: null, googleAuthBrokenAt: null,
    autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
  }) as User;
  const ctx = buildTestApp({ now: () => t, users: [user('u1', 'a@example.com', 'g-1'), user('u2', 'b@example.com', null)] });
  const login = (email: string, password = 'wrong') => ctx.app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
  const fail = async (email: string, times: number) => {
    for (let i = 0; i < times; i += 1) expect((await login(email)).statusCode).toBe(401);
  };
  return { ctx, login, fail, advance: (ms: number) => { t += ms; } };
}

describe('POST /auth/login attempts per email', () => {
  it('refuses the 11th attempt within 15 minutes, even with the right password', async () => {
    const { login, fail, advance } = setup();
    await fail('a@example.com', 10);
    advance(5 * MINUTE);
    const res = await login('a@example.com', PASSWORD);
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('600');
    expect(res.json()).toEqual({
      code: 'too_many_attempts',
      message: 'Too many sign-in attempts for this email. Try again in 10 minutes, or sign in with Google if it is connected to your account.',
    });
  });

  it('accepts the right password again once the window has ended, however often it was tried meanwhile', async () => {
    const { login, fail, advance } = setup();
    await fail('a@example.com', 10);
    advance(14 * MINUTE + 59_500);
    const late = await login('a@example.com', PASSWORD);
    expect(late.statusCode).toBe(429);
    expect(late.headers['retry-after']).toBe('1'); // rounded up, never 0
    expect(late.json().message).toContain('Try again in 1 minute,');
    advance(500);
    expect((await login('a@example.com', PASSWORD)).statusCode).toBe(200);
  });

  it('checks no more than 10 passwords when the attempts arrive in parallel', async () => {
    const { ctx, login } = setup();
    const lookups = vi.spyOn(ctx.users, 'findByEmail');
    const results = await Promise.all(Array.from({ length: 25 }, () => login('a@example.com')));
    expect(results.filter((r) => r.statusCode === 401)).toHaveLength(10);
    expect(results.filter((r) => r.statusCode === 429)).toHaveLength(15);
    expect(lookups).toHaveBeenCalledTimes(10);
  });

  it('starts over after a successful sign-in', async () => {
    const { login, fail } = setup();
    await fail('a@example.com', 9);
    expect((await login('a@example.com', PASSWORD)).statusCode).toBe(200);
    await fail('a@example.com', 10);
    expect((await login('a@example.com')).statusCode).toBe(429);
  });

  it('answers an unknown email exactly like a known one', async () => {
    const { login } = setup();
    const answers = async (email: string) => {
      const seen = [];
      for (let i = 0; i < 11; i += 1) {
        const res = await login(email);
        seen.push({ status: res.statusCode, body: res.json(), retryAfter: res.headers['retry-after'] });
      }
      return seen;
    };
    const known = await answers('a@example.com');
    expect(known.at(-1)?.status).toBe(429);
    expect(await answers('ghost@example.com')).toEqual(known);
  });

  it('counts case variants of an address together, and other addresses apart', async () => {
    const { login, fail } = setup();
    await fail('a@example.com', 5);
    await fail('A@Example.COM', 5);
    expect((await login('a@EXAMPLE.com', PASSWORD)).statusCode).toBe(429);
    expect((await login('b@example.com', PASSWORD)).statusCode).toBe(200);
  });

  it('refuses an address with spaces around it before any attempt, so it is no way around the limit', async () => {
    const { ctx, login, fail } = setup();
    await fail('a@example.com', 10);
    const lookups = vi.spyOn(ctx.users, 'findByEmail');
    for (const email of [' a@example.com', 'a@example.com ', 'a@example.com\n']) {
      expect((await login(email, PASSWORD)).statusCode).toBe(400);
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it('leaves Google sign-in and signed-in sessions alone while limited', async () => {
    const { ctx, login, fail } = setup();
    await fail('a@example.com', 10);
    expect((await login('a@example.com')).statusCode).toBe(429);
    expect((await googleCallback(ctx.app, await startGoogleFlow(ctx.app))).statusCode).toBe(200);
    const session = await ctx.app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${await tokenFor(ctx.app, 'u1')}` } });
    expect(session.statusCode).toBe(200);
  });

  it('keeps its counts per app instance', async () => {
    const first = setup();
    await first.fail('a@example.com', 10);
    const second = setup();
    expect((await second.login('a@example.com', PASSWORD)).statusCode).toBe(200);
  });
});
