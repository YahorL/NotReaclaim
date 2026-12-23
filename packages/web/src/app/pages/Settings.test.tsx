import { describe, it, expect, vi } from 'vitest';
import { act, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { Settings } from '../../api/types';
import { ApiError } from '../../api/client';
import { renderWithProviders, fakeApiClient, gatewayError } from '../../test/fakes';
import { Settings as SettingsPage } from './Settings';
import { tokenStore } from '../../auth/tokenStore';

const settings = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: 'UTC',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
  horizonDays: 7, defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 7_200_000,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});

/**
 * Under fake timers (setTimeout only): lets the page's fetches answer and the renders they cause
 * settle, a round at a time — TanStack Query hands each answer over on a setTimeout(0), and React
 * renders what an act queued only when that act ends, so a render that starts another fetch (a
 * section mounting) needs another round. Replaces findBy/waitFor, which would wait on a faked
 * setTimeout, and any wall-clock wait.
 */
async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) await act(async () => { await vi.advanceTimersByTimeAsync(10); });
}

describe('Settings page', () => {
  it('shows a loading state', () => {
    const api = fakeApiClient({ getSettings: () => new Promise(() => {}) } as never);
    renderWithProviders(<SettingsPage />, { api });
    expect(screen.getByText(/loading settings/i)).toBeInTheDocument();
  });

  it('treats a 404 as first-time setup and seeds defaults (Mon–Fri on)', async () => {
    const api = fakeApiClient({ getSettings: () => Promise.reject(new ApiError(404, 'not_found', 'Settings not configured')) } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect((screen.getByTestId('day-1-toggle') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('day-0-toggle') as HTMLInputElement).checked).toBe(false);
  });

  it('first-time setup (404): a section reading the settings query itself (Connected apps, via useTimezone) does not send the page back to "Loading…" in a loop', async () => {
    // Fake timers (see settle): every fetch, render and — were it back — refetch loop plays out in
    // order, however slow the machine. With real time the page could take longer than findBy's 1 s
    // to render under full-suite load, and a fixed 100 ms wait could end before a loop showed.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const getSettings = vi.fn(() => Promise.reject(new ApiError(404, 'not_found', 'Settings not configured')));
      const app = { id: 'g1', clientName: 'Claude', clientHost: 'claude.ai', createdAt: '2026-11-26T23:30:00.000Z', lastUsedAt: null };
      renderWithProviders(<SettingsPage />, { api: fakeApiClient({ getSettings, listConnectedApps: async () => [app] } as never) });
      await settle(); // ten rounds: a loop (two rounds a lap) would be several laps in by the end
      expect(screen.getByText('Connected Nov 26, 2026')).toBeInTheDocument(); // the browser zone (UTC in tests)
      expect(screen.getByTestId('settings-form')).toBeInTheDocument();
      expect(screen.queryByText(/loading settings/i)).not.toBeInTheDocument();
      expect(getSettings.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('prefills from existing settings and saves the converted input with a PATCH that leaves the buffers out', async () => {
    const patchSettings = vi.fn(async () => settings());
    const putSettings = vi.fn(async () => settings());
    const api = fakeApiClient({ getSettings: async () => settings({ meetingBufferMs: 300_000, taskBufferMs: 600_000 }), patchSettings, putSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect((screen.getByTestId('horizon') as HTMLInputElement).value).toBe('7');
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(patchSettings).toHaveBeenCalled());
    const input = (patchSettings.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(input.timezone).toBe('UTC');
    expect(input.workingHours).toHaveLength(1);
    // The buffers belong to the Buffers page: sending the values loaded here would revert a
    // buffer change saved there meanwhile.
    expect(input).not.toHaveProperty('meetingBufferMs');
    expect(input).not.toHaveProperty('taskBufferMs');
    // The horizon is sent only when edited (a value stored before the 90-day cap must not block the save).
    expect(Object.keys(input).sort()).toEqual(
      ['dayStartMinute', 'defaultMaxChunkMs', 'defaultMinChunkMs', 'fillShortGaps', 'requireStartToTrack', 'timezone', 'workingHours'],
    );
    expect(putSettings).not.toHaveBeenCalled();
  });

  it('turning "Fill short gaps" on is saved with the page\'s PATCH and shows as saved', async () => {
    const patchSettings = vi.fn(async () => settings({ fillShortGaps: true }));
    renderWithProviders(<SettingsPage />, { api: fakeApiClient({ getSettings: async () => settings(), patchSettings } as never) });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect(screen.getByTestId('fill-short-gaps')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('fill-short-gaps'));
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(patchSettings).toHaveBeenCalled());
    expect((patchSettings.mock.calls[0] as unknown[])[0]).toMatchObject({ fillShortGaps: true });
    await waitFor(() => expect(screen.getByTestId('saved')).toBeInTheDocument());
  });

  it('a stored buffer above 24 h (from before the cap) no longer blocks a Settings save', async () => {
    const patchSettings = vi.fn(async () => settings());
    const api = fakeApiClient({ getSettings: async () => settings({ meetingBufferMs: 30 * 3_600_000 }), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect(screen.getByTestId('save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(screen.getByTestId('saved')).toBeInTheDocument());
    expect((patchSettings.mock.calls[0] as unknown[])[0]).not.toHaveProperty('meetingBufferMs');
    expect(screen.queryByTestId('form-error')).not.toBeInTheDocument();
  });

  // A horizon stored before the 90-day cap stays visible with a hint and is left out of the PATCH
  // while unedited, so the other settings still save; only an edit is held to the cap.
  it('a stored horizon above 90 days (from before the cap): other settings still save, without the horizon', async () => {
    const patchSettings = vi.fn(async () => settings({ horizonDays: 400, timezone: 'America/New_York' }));
    const api = fakeApiClient({ getSettings: async () => settings({ horizonDays: 400 }), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect((screen.getByTestId('horizon') as HTMLInputElement).value).toBe('400');
    expect(screen.getByTestId('horizon-capped-hint')).toHaveTextContent('Planning uses the first 90 days. Lower this to save a new horizon.');
    expect(screen.queryByTestId('err-horizonDays')).not.toBeInTheDocument();
    fireEvent.change(screen.getByTestId('timezone'), { target: { value: 'America/New_York' } });
    expect(screen.getByTestId('save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(patchSettings).toHaveBeenCalledTimes(1));
    const sent = (patchSettings.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(sent).toMatchObject({ timezone: 'America/New_York' });
    expect(sent).not.toHaveProperty('horizonDays');
    await waitFor(() => expect(screen.getByTestId('saved')).toBeInTheDocument());
  });

  it('a stored horizon above 90 days: editing it to 91 is refused before any request; 90 is sent', async () => {
    const patchSettings = vi.fn(async () => settings({ horizonDays: 90 }));
    const api = fakeApiClient({ getSettings: async () => settings({ horizonDays: 400 }), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('horizon'), { target: { value: '91' } });
    expect(screen.getByTestId('err-horizonDays')).toHaveTextContent('Horizon can be at most 90 days');
    expect(screen.queryByTestId('horizon-capped-hint')).not.toBeInTheDocument();
    expect(screen.getByTestId('save')).toBeDisabled();
    fireEvent.change(screen.getByTestId('horizon'), { target: { value: '90' } });
    expect(screen.getByTestId('save')).toBeEnabled();
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(patchSettings).toHaveBeenCalledTimes(1));
    expect((patchSettings.mock.calls[0] as unknown[])[0]).toMatchObject({ horizonDays: 90 });
  });

  it('first-time setup (no settings yet, so nothing to PATCH) creates them with a PUT whose buffers are the defaults', async () => {
    const patchSettings = vi.fn(async () => settings());
    const putSettings = vi.fn(async () => settings());
    const api = fakeApiClient({
      getSettings: () => Promise.reject(new ApiError(404, 'not_found', 'Settings not configured')), patchSettings, putSettings,
    } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(putSettings).toHaveBeenCalledTimes(1));
    expect((putSettings.mock.calls[0] as unknown[])[0]).toMatchObject({ meetingBufferMs: 0, taskBufferMs: 0, horizonDays: 14 });
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it('first-time setup: turning Require Start on asks nothing (there is no tracked time yet) (W7)', async () => {
    const putSettings = vi.fn(async () => settings());
    const api = fakeApiClient({
      getSettings: () => Promise.reject(new ApiError(404, 'not_found', 'Settings not configured')), putSettings,
    } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('require-start'));
    fireEvent.click(screen.getByTestId('save'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(putSettings).toHaveBeenCalledTimes(1));
    expect((putSettings.mock.calls[0] as unknown[])[0]).toMatchObject({ requireStartToTrack: true });
  });

  it('configured settings (a row exists): turning Require Start on asks first (round 3)', async () => {
    const patchSettings = vi.fn(async () => settings({ requireStartToTrack: true }));
    renderWithProviders(<SettingsPage />, { api: fakeApiClient({ getSettings: async () => settings({ requireStartToTrack: false }), patchSettings } as never) });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('require-start'));
    fireEvent.click(screen.getByTestId('save'));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it('first-time setup, then a row exists: the next switch on asks (round 3)', async () => {
    let configured = false;
    // The PUT creates the row: from then on GET answers with it.
    const putSettings = vi.fn(async () => { configured = true; return settings({ requireStartToTrack: false }); });
    const patchSettings = vi.fn(async () => settings({ requireStartToTrack: true }));
    const getSettings = vi.fn(async () => {
      if (!configured) throw new ApiError(404, 'not_found', 'Settings not configured');
      return settings({ requireStartToTrack: false });
    });
    renderWithProviders(<SettingsPage />, { api: fakeApiClient({ getSettings, putSettings, patchSettings } as never) });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('save')); // first save creates the row (Require Start off)
    await waitFor(() => expect(putSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('saved')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('require-start'));
    fireEvent.click(screen.getByTestId('save'));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(patchSettings).not.toHaveBeenCalled();
  });

  // Item 8: centered layout
  it('wraps content in a centered max-width container', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    const { container } = renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    const wrapper = container.querySelector('.mx-auto');
    expect(wrapper).not.toBeNull();
    expect(wrapper!.className).toContain('max-w-');
  });

  it('offers the Appearance theme choice and the Account section', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    const appearance = screen.getByTestId('appearance-section');
    expect(within(appearance).getByRole('radiogroup', { name: 'Theme' })).toBeInTheDocument();
    expect(within(appearance).getAllByRole('radio').map((r) => r.textContent)).toEqual(['System', 'Light', 'Dark']);
    expect(screen.getByTestId('account-section')).toBeInTheDocument();
    // Appearance applies instantly, so it lives outside the Save form
    expect(within(screen.getByTestId('settings-form')).queryByRole('radiogroup', { name: 'Theme' })).toBeNull();
  });

  it('renders Connected apps right after the Account section', async () => {
    const api = fakeApiClient({ getSettings: async () => settings(), listConnectedApps: async () => [] } as never);
    renderWithProviders(<SettingsPage />, { api });
    const connected = await screen.findByTestId('connected-apps-section');
    expect(screen.getByTestId('account-section').nextElementSibling).toBe(connected);
  });

  it('dates Connected apps in settings.timezone, not the browser zone', async () => {
    // Tests run in UTC; 23:30 UTC on Nov 26 is already Nov 27 in Tokyo.
    const app = { id: 'g1', clientName: 'Claude', clientHost: 'claude.ai', createdAt: '2026-11-26T23:30:00.000Z', lastUsedAt: null, expired: false };
    const api = fakeApiClient({ getSettings: async () => settings({ timezone: 'Asia/Tokyo' }), listConnectedApps: async () => [app] } as never);
    // Fake timers (see settle): with real time, under full-suite load the page could take longer
    // than findBy's 1 s to render.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<SettingsPage />, { api });
      await settle();
      expect(screen.getByText('Connected Nov 27, 2026')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  }, 15_000);

  it('shows the build version footer with the injected sha and date', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage version={{ version: 'a1b2c3d', buildDate: '2026-08-12' }} />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    expect(screen.getByTestId('app-version')).toHaveTextContent('NotReclaim a1b2c3d · built 2026-08-12');
  });

  it('shows the server\'s message when a save is rejected', async () => {
    const patchSettings = vi.fn(async () => { throw new ApiError(400, 'validation_error', 'timezone: must be a valid IANA time zone'); });
    const api = fakeApiClient({ getSettings: async () => settings(), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(screen.getByTestId('form-error')).toHaveTextContent('timezone: must be a valid IANA time zone'));
  });

  it('says it could not save when the request never reached the server (network failure)', async () => {
    const patchSettings = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const api = fakeApiClient({ getSettings: async () => settings(), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(screen.getByTestId('form-error')).toHaveTextContent("Couldn't save. Check your connection and try again."));
    expect(screen.queryByTestId('saved')).not.toBeInTheDocument();
  });

  it('says it could not save when the API is down behind its proxy (502 page), not "Request failed with status 502"', async () => {
    const failure = await gatewayError(502);
    const patchSettings = vi.fn(async () => { throw failure; });
    const api = fakeApiClient({ getSettings: async () => settings(), patchSettings } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('save'));
    await waitFor(() => expect(screen.getByTestId('form-error')).toHaveTextContent("Couldn't save. Check your connection and try again."));
    expect(screen.getByTestId('form-error')).not.toHaveTextContent(/status 502/);
  });

  it('omits the build date when it is unknown', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage version={{ version: 'dev', buildDate: null }} />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    const el = screen.getByTestId('app-version');
    expect(el).toHaveTextContent('NotReclaim dev');
    expect(el.textContent).not.toMatch(/built/i);
  });
});

describe('Settings page — mobile-only rows', () => {
  it('links to Buffers and Hours below md', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    const links = screen.getByTestId('mobile-settings-links');
    expect(links.className).toContain('md:hidden');
    expect(within(links).getByRole('link', { name: 'Buffers' })).toHaveAttribute('href', '/buffers');
    expect(within(links).getByRole('link', { name: 'Hours' })).toHaveAttribute('href', '/hours');
  });

  it('offers an account row with sign out below md', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    const row = screen.getByTestId('mobile-account-row');
    expect(row.className).toContain('md:hidden');
    expect(within(row).getByRole('button', { name: /sign out/i })).toBeInTheDocument();
  });

  it('clears the stored session when the mobile Sign out is pressed', async () => {
    tokenStore.set({ token: 'jwt', userId: 'u1' });
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByTestId('settings-form')).toBeInTheDocument());
    fireEvent.click(within(screen.getByTestId('mobile-account-row')).getByRole('button', { name: /sign out/i }));
    expect(tokenStore.get()).toBeNull();
  });

  it('gives Sign out a touch-sized target', async () => {
    const api = fakeApiClient({ getSettings: async () => settings() } as never);
    renderWithProviders(<SettingsPage />, { api });
    await waitFor(() => expect(screen.getByText('Sign out')).toBeInTheDocument());
    expect(screen.getByText('Sign out').className).toContain('coarse:py-3');
  });
});
