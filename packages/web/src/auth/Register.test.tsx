import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithProviders, fakeApiClient } from '../test/fakes';
import { Register } from './Register';

beforeEach(() => localStorage.clear());

describe('Register', () => {
  it('registers and stores the token', async () => {
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const register = vi.fn(async () => ({ token: 't', userId: 'u' }));
    renderWithProviders(<Register />, { api: fakeApiClient({ register }) });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'longenough1' } });
    fireEvent.click(screen.getByRole('button', { name: /create account/i }));
    await waitFor(() => expect(register).toHaveBeenCalled());
    expect(localStorage.getItem('notreclaim.auth')).toContain('"token":"t"');
  });

  it('surfaces a closed-registration message', async () => {
    const register = vi.fn(async () => { const { ApiError } = await import('../api/client'); throw new ApiError(403, 'registration_closed', 'Registration is closed'); });
    renderWithProviders(<Register />, { api: fakeApiClient({ register }) });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'longenough1' } });
    fireEvent.click(screen.getByRole('button', { name: /create account/i }));
    expect(await screen.findByText(/registration is closed/i)).toBeInTheDocument();
  });

  it('signs up with Google, carrying the invite code', async () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const getConsentUrl = vi.fn(async () => ({ url: 'https://accounts.google/consent' }));
    renderWithProviders(<Register />, { api: fakeApiClient({ getConsentUrl }) });
    fireEvent.change(screen.getByLabelText(/invite code/i), { target: { value: ' INV-1 ' } });
    fireEvent.click(screen.getByRole('button', { name: /sign up with google/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.google/consent'));
    expect(getConsentUrl).toHaveBeenCalledWith('INV-1');
  });

  it('starts the Google sign-up on Enter in the invite field', async () => {
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const getConsentUrl = vi.fn(async () => ({ url: 'u' }));
    renderWithProviders(<Register />, { api: fakeApiClient({ getConsentUrl }) });
    const invite = screen.getByLabelText<HTMLInputElement>(/invite code/i);
    fireEvent.change(invite, { target: { value: 'INV-1' } });
    // jsdom does not turn Enter into a submit: Enter submits the field's form through its submit button.
    expect(invite.form?.querySelector('[type=submit]')).toBe(screen.getByRole('button', { name: /sign up with google/i }));
    fireEvent.submit(invite.form!);
    await waitFor(() => expect(getConsentUrl).toHaveBeenCalledWith('INV-1'));
  });

  it('signs up with Google without a code when none is entered', async () => {
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    const getConsentUrl = vi.fn(async () => ({ url: 'u' }));
    renderWithProviders(<Register />, { api: fakeApiClient({ getConsentUrl }) });
    fireEvent.click(screen.getByRole('button', { name: /sign up with google/i }));
    await waitFor(() => expect(getConsentUrl).toHaveBeenCalledWith(undefined));
  });

  it('says so when the Google sign-up cannot start', async () => {
    const getConsentUrl = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<Register />, { api: fakeApiClient({ getConsentUrl }) });
    fireEvent.click(screen.getByRole('button', { name: /sign up with google/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't start the Google sign-up. Please try again.");
    expect(screen.getByRole('button', { name: /sign up with google/i })).toBeEnabled();
  });

  it('puts Google first and says a password sign-up needs an invite made for the address', async () => {
    const register = vi.fn(async () => ({ token: 't', userId: 'u' }));
    vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    renderWithProviders(<Register />, { api: fakeApiClient({ register }) });
    const google = screen.getByRole('button', { name: /sign up with google/i });
    const password = screen.getByRole('button', { name: /create account/i });
    expect(google.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('Prefer a password? When sign-ups are open, that needs an invite made for your email address.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/invite code/i), { target: { value: 'INV-1' } });
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'a@x.com' } });
    fireEvent.change(screen.getByLabelText(/password/i), { target: { value: 'longenough1' } });
    fireEvent.click(password);
    await waitFor(() => expect(register).toHaveBeenCalledWith({ email: 'a@x.com', password: 'longenough1', inviteCode: 'INV-1' }));
  });
});
