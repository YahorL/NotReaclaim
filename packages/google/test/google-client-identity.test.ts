import { describe, it, expect, vi, beforeEach } from 'vitest';

// The identity-only sign-in goes through google-auth-library (consent URL, code exchange,
// id-token verification), so the library is stubbed to capture exactly what is asked of it.
const { generateAuthUrlMock, getTokenMock, verifyIdTokenMock, setCredentialsMock, constructed } = vi.hoisted(() => ({
  generateAuthUrlMock: vi.fn(),
  getTokenMock: vi.fn(),
  verifyIdTokenMock: vi.fn(),
  setCredentialsMock: vi.fn(),
  constructed: [] as Array<{ redirectUri?: string }>,
}));
vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    constructor(opts: { redirectUri?: string }) { constructed.push(opts); }
    generateAuthUrl(opts: unknown): string { return generateAuthUrlMock(opts); }
    getToken(code: string): Promise<unknown> { return getTokenMock(code); }
    verifyIdToken(opts: unknown): Promise<unknown> { return verifyIdTokenMock(opts); }
    setCredentials(creds: unknown): void { setCredentialsMock(creds); }
  },
}));

import { createGoogleClient } from '../src/google-client.js';
import { GoogleAuthError } from '../src/errors.js';

const client = createGoogleClient({ clientId: 'cid', clientSecret: 'secret' });
const REDIRECT = 'https://mcp.example/oauth/google/callback';

/** A verified id_token ticket carrying the given claims. */
function ticket(payload: Record<string, unknown> | undefined) {
  return { getPayload: () => payload };
}

beforeEach(() => {
  generateAuthUrlMock.mockReset().mockReturnValue('https://accounts.google.com/o/oauth2/v2/auth?x');
  getTokenMock.mockReset();
  verifyIdTokenMock.mockReset();
  setCredentialsMock.mockReset();
  constructed.length = 0;
});

describe('googleClient.getIdentityConsentUrl', () => {
  it('getIdentityConsentUrl asks for openid email with select_account and no offline access', () => {
    const url = client.getIdentityConsentUrl(REDIRECT, 'tx-state');

    expect(url).toBe('https://accounts.google.com/o/oauth2/v2/auth?x');
    expect(generateAuthUrlMock).toHaveBeenCalledTimes(1);
    const opts = generateAuthUrlMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(opts.scope).toEqual(['openid', 'email']);
    expect(opts.prompt).toBe('select_account');
    expect(opts.access_type).toBeUndefined();
    expect(opts.state).toBe('tx-state');
    expect(constructed.at(-1)?.redirectUri).toBe(REDIRECT);
  });
});

describe('googleClient.exchangeIdentityCode', () => {
  it('exchangeIdentityCode verifies the id_token against the client id and needs no refresh token', async () => {
    getTokenMock.mockResolvedValue({ tokens: { id_token: 'x', access_token: 'a' } });
    verifyIdTokenMock.mockResolvedValue(ticket({ sub: 'g-42', email: 'owner@example.com', email_verified: true }));

    const identity = await client.exchangeIdentityCode('the-code', REDIRECT);

    expect(identity).toEqual({ googleUserId: 'g-42', email: 'owner@example.com', emailVerified: true });
    expect(getTokenMock).toHaveBeenCalledWith('the-code');
    expect(verifyIdTokenMock).toHaveBeenCalledWith({ idToken: 'x', audience: 'cid' });
    expect(constructed[0]?.redirectUri).toBe(REDIRECT); // the client the code is exchanged with
    // Identity only: the access token is never installed as credentials, and nothing is refreshed.
    expect(setCredentialsMock).not.toHaveBeenCalled();
  });

  it('reports an absent email_verified claim as unverified', async () => {
    getTokenMock.mockResolvedValue({ tokens: { id_token: 'x' } });
    verifyIdTokenMock.mockResolvedValue(ticket({ sub: 'g-42', email: 'owner@example.com' }));

    expect(await client.exchangeIdentityCode('c', REDIRECT)).toEqual({
      googleUserId: 'g-42', email: 'owner@example.com', emailVerified: false,
    });
  });

  it('exchangeIdentityCode without an id_token throws GoogleAuthError', async () => {
    getTokenMock.mockResolvedValue({ tokens: { access_token: 'a', refresh_token: 'r' } });

    await expect(client.exchangeIdentityCode('c', REDIRECT)).rejects.toBeInstanceOf(GoogleAuthError);
    expect(verifyIdTokenMock).not.toHaveBeenCalled();
  });

  it('an id_token without a sub throws GoogleAuthError', async () => {
    getTokenMock.mockResolvedValue({ tokens: { id_token: 'x' } });
    verifyIdTokenMock.mockResolvedValue(ticket({ email: 'owner@example.com', email_verified: true }));

    await expect(client.exchangeIdentityCode('c', REDIRECT)).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it('an id_token without an email throws GoogleAuthError', async () => {
    getTokenMock.mockResolvedValue({ tokens: { id_token: 'x' } });
    verifyIdTokenMock.mockResolvedValue(ticket({ sub: 'g-42' }));

    await expect(client.exchangeIdentityCode('c', REDIRECT)).rejects.toBeInstanceOf(GoogleAuthError);
  });

  it('an id_token with no payload throws GoogleAuthError', async () => {
    getTokenMock.mockResolvedValue({ tokens: { id_token: 'x' } });
    verifyIdTokenMock.mockResolvedValue(ticket(undefined));

    await expect(client.exchangeIdentityCode('c', REDIRECT)).rejects.toBeInstanceOf(GoogleAuthError);
  });
});
