import { describe, it, expect, vi, afterEach } from 'vitest';
import { screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { AccountSection } from './AccountSection';

afterEach(() => { vi.unstubAllGlobals(); });

const disconnected = async () => ({ connected: false, brokenAt: null });

describe('AccountSection', () => {
  it('sets a password', async () => {
    const setPassword = vi.fn(async () => undefined);
    renderWithProviders(<AccountSection />, { api: fakeApiClient({ setPassword, getGoogleStatus: disconnected }) });
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: 'longenough1' } });
    fireEvent.click(screen.getByRole('button', { name: /save password/i }));
    await waitFor(() => expect(setPassword).toHaveBeenCalledWith('longenough1'));
  });

  it('says it could not save the password when the request fails without a server answer', async () => {
    const setPassword = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<AccountSection />, { api: fakeApiClient({ setPassword, getGoogleStatus: disconnected }) });
    fireEvent.change(screen.getByLabelText(/new password/i), { target: { value: 'longenough1' } });
    fireEvent.click(screen.getByRole('button', { name: /save password/i }));
    await waitFor(() => expect(screen.getByText("Couldn't save. Check your connection and try again.")).toBeInTheDocument());
  });

  it('starts the Connect Google flow when not connected', async () => {
    const getLinkGoogleUrl = vi.fn(async () => ({ url: 'https://consent.example/x' }));
    const assign = vi.fn();
    vi.stubGlobal('location', { assign } as unknown as Location);
    renderWithProviders(<AccountSection />, { api: fakeApiClient({ getLinkGoogleUrl, getGoogleStatus: disconnected }) });
    fireEvent.click(await screen.findByRole('button', { name: /connect google/i }));
    await waitFor(() => expect(getLinkGoogleUrl).toHaveBeenCalled());
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://consent.example/x'));
  });

  it('shows a connected indicator instead of Connect when the link is healthy', async () => {
    renderWithProviders(<AccountSection />, {
      api: fakeApiClient({ getGoogleStatus: async () => ({ connected: true, brokenAt: null }) }),
    });
    expect(await screen.findByTestId('google-connected')).toHaveTextContent(/connected/i);
    expect(screen.queryByRole('button', { name: /^connect google/i })).toBeNull();
  });

  it('offers Reconnect when the connection is broken', async () => {
    const getLinkGoogleUrl = vi.fn(async () => ({ url: 'https://consent.example/again' }));
    const assign = vi.fn();
    vi.stubGlobal('location', { assign } as unknown as Location);
    renderWithProviders(<AccountSection />, {
      api: fakeApiClient({ getLinkGoogleUrl, getGoogleStatus: async () => ({ connected: true, brokenAt: '2026-08-24T10:00:00.000Z' }) }),
    });
    expect(await screen.findByTestId('google-broken')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://consent.example/again'));
    expect(screen.queryByTestId('google-link-error')).toBeNull();
  });

  it('says so when the link flow cannot be started', async () => {
    renderWithProviders(<AccountSection />, {
      api: fakeApiClient({
        getLinkGoogleUrl: async () => { throw new Error('offline'); },
        getGoogleStatus: disconnected,
      }),
    });
    fireEvent.click(await screen.findByRole('button', { name: /connect google/i }));
    expect(await screen.findByTestId('google-link-error')).toHaveTextContent(/could not start/i);
  });

  describe('a Google link refused at the callback (/settings?googleError=… from AuthCallback)', () => {
    it.each([
      ['access_denied', /cancelled/i],
      ['invalid_state', /expired or was started in another tab/i],
      ['google_error', /couldn't complete/i],
      ['google_unreachable', /^Google could not be reached\. Please try again in a moment\./],
      ['google_already_linked', /already linked to another NotReclaim account/i],
      // Sign-in codes that reach Settings when AuthCallback finds a stored session.
      ['google_sign_in_conflict', /changed while Google was connecting/i],
      ['google_email_taken', /can't take over an existing account with that email/i],
      ['something_new', /didn't complete/i],
    ])('shows %s as a dismissible alert in the Google area', async (code, text) => {
      renderWithProviders(<AccountSection />, {
        api: fakeApiClient({ getGoogleStatus: disconnected }),
        initialEntries: [`/settings?googleError=${code}`],
      });
      const alert = await screen.findByTestId('google-callback-error');
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveTextContent(text);
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      await waitFor(() => expect(screen.queryByTestId('google-callback-error')).toBeNull());
    });

    it('shows no notice without a code', async () => {
      renderWithProviders(<AccountSection />, { api: fakeApiClient({ getGoogleStatus: disconnected }), initialEntries: ['/settings'] });
      await screen.findByRole('button', { name: /connect google/i });
      expect(screen.queryByTestId('google-callback-error')).toBeNull();
    });
  });
});
