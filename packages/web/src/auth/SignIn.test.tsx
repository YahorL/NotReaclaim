import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { SignIn } from './SignIn';
import { renderWithProviders, fakeApiClient } from '../test/fakes';

beforeEach(() => localStorage.clear());

describe('SignIn', () => {
  it('redirects to the Google consent URL on click', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const api = fakeApiClient({ getConsentUrl: async () => ({ url: 'https://accounts.google/consent' }) });

    renderWithProviders(<SignIn />, { api });
    fireEvent.click(screen.getByRole('button', { name: /sign in with google/i }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google/consent'));
  });

  it('says so when the Google sign-in cannot start', async () => {
    const getConsentUrl = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<SignIn />, { api: fakeApiClient({ getConsentUrl }), initialEntries: ['/signin?error=access_denied'] });
    fireEvent.click(screen.getByRole('button', { name: /sign in with google/i }));
    // Alone: it replaces the error of the attempt before.
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't start the Google sign-in. Please try again."));
    expect(screen.getByRole('button', { name: /sign in with google/i })).toBeEnabled();
  });

  it('logs in with email + password and stores the token', async () => {
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const login = vi.fn(async () => ({ token: 't', userId: 'u' }));
    renderWithProviders(<SignIn />, { api: fakeApiClient({ login }) });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'longenough1' } });
    fireEvent.click(screen.getByRole('button', { name: /sign in$/i }));
    await waitFor(() => expect(login).toHaveBeenCalledWith({ email: 'a@x.com', password: 'longenough1' }));
    expect(JSON.parse(localStorage.getItem('notreclaim.auth')!)).toMatchObject({ token: 't', userId: 'u' });
  });

  it('shows an error on bad credentials', async () => {
    const login = vi.fn(async () => { const { ApiError } = await import('../api/client'); throw new ApiError(401, 'invalid_credentials', 'Invalid email or password'); });
    renderWithProviders(<SignIn />, { api: fakeApiClient({ login }) });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: /sign in$/i }));
    expect(await screen.findByText(/invalid email or password/i)).toBeInTheDocument();
  });

  it('says to wait or use Google when there were too many attempts', async () => {
    const message = 'Too many sign-in attempts for this email. Try again in 10 minutes, or sign in with Google if it is connected to your account.';
    const login = vi.fn(async () => { const { ApiError } = await import('../api/client'); throw new ApiError(429, 'too_many_attempts', message); });
    renderWithProviders(<SignIn />, { api: fakeApiClient({ login }) });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: /sign in$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: /sign in with google/i })).toBeEnabled();
  });

  describe('a refused Google sign-in (/signin?error=… from AuthCallback)', () => {
    it.each([
      ['invalid_state', 'That sign-in expired or was started in another tab. Please try again.'],
      ['access_denied', 'Google sign-in was cancelled.'],
      ['google_error', "Google couldn't complete the sign-in. Please try again."],
      ['google_unreachable', 'Google could not be reached. Please try again in a moment.'],
      ['registration_closed', "There's no account for that Google address, and sign-ups are closed."],
      ['invalid_invite', "There's no account for that Google address yet. Creating one needs a valid invite."],
      ['email_unverified', "Your Google email address isn't verified, so it can't be used to sign in."],
      // A link whose session token was gone by the time AuthCallback ran lands here, not in Settings.
      ['google_already_linked', 'That Google account is already linked to another NotReclaim account.'],
      // Two sign-ins for one Google account raced and nobody held it by the time the loser looked.
      ['google_sign_in_conflict', 'That account changed while you were signing in. Please try again.'],
      // Google sign-in links by email only to a passwordless, unlinked account (2026-12-19).
      ['google_email_taken', 'An account with this email already exists. Sign in with your password (or the Google account it already uses), then connect Google from Settings.'],
      ['something_new', "Sign-in didn't complete. Please try again."],
    ])('shows %s in plain language as an alert', async (code, message) => {
      renderWithProviders(<SignIn />, { initialEntries: [`/signin?error=${code}`] });
      expect(screen.getByRole('alert')).toHaveTextContent(message);
    });

    it('shows no alert without an error', () => {
      renderWithProviders(<SignIn />, { initialEntries: ['/signin'] });
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('replaces the Google error with a password sign-in failure', async () => {
      const login = vi.fn(async () => { const { ApiError } = await import('../api/client'); throw new ApiError(401, 'invalid_credentials', 'Invalid email or password'); });
      renderWithProviders(<SignIn />, { api: fakeApiClient({ login }), initialEntries: ['/signin?error=access_denied'] });
      fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
      fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'nope' } });
      fireEvent.click(screen.getByRole('button', { name: /sign in$/i }));
      expect(await screen.findByText(/invalid email or password/i)).toBeInTheDocument();
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    });
  });
});
