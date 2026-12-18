import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import type { ConnectedApp, Settings } from '../../api/types';
import { ConnectedAppsSection } from './ConnectedAppsSection';

// Dates render in settings.timezone (read by the section itself): 23:30 UTC on Nov 26 is already Nov 27 in Tokyo.
const ZONE = 'Asia/Tokyo';
const zoneSettings = async () => ({ timezone: ZONE }) as Settings;

const claude: ConnectedApp = {
  id: 'g1', clientName: 'Claude', clientHost: 'claude.ai',
  createdAt: '2026-11-26T23:30:00.000Z', lastUsedAt: '2026-11-28T09:00:00.000Z', expired: false,
};
const inspector: ConnectedApp = {
  id: 'g2', clientName: 'Custom client', clientHost: 'local-inspector',
  createdAt: '2026-11-20T12:00:00.000Z', lastUsedAt: null, expired: false,
};
/** A grant whose refresh token expired (idle past 30 days): listed until the server purges it. */
const lapsed: ConnectedApp = {
  id: 'g3', clientName: 'Claude', clientHost: 'claude.ai',
  createdAt: '2026-09-01T12:00:00.000Z', lastUsedAt: '2026-10-01T12:00:00.000Z', expired: true,
};

describe('ConnectedAppsSection', () => {
  it('shows the empty state', async () => {
    renderWithProviders(<ConnectedAppsSection />, { api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [] }) });
    const section = screen.getByTestId('connected-apps-section');
    expect(within(section).getByRole('heading', { name: 'Connected apps' })).toBeInTheDocument();
    expect(await within(section).findByText(
      'No apps are connected. Add NotReclaim as a custom connector in Claude to connect one.',
    )).toBeInTheDocument();
  });

  it('lists the client name, host, and connected and last-used dates', async () => {
    renderWithProviders(<ConnectedAppsSection />, { api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [claude, inspector] }) });
    const rows = await screen.findAllByTestId('connected-app');
    expect(rows).toHaveLength(2);

    await waitFor(() => expect(within(rows[0]!).getByText('Connected Nov 27, 2026')).toBeInTheDocument());
    expect(within(rows[0]!).getByText('Claude')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('claude.ai')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Last used Nov 28, 2026')).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();

    expect(within(rows[1]!).getByText('Custom client')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('local-inspector')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Connected Nov 20, 2026')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Last used never')).toBeInTheDocument();
  });

  it('Revoke asks for confirmation, then calls revokeConnectedApp and refetches', async () => {
    let apps = [claude, inspector];
    const listConnectedApps = vi.fn(async () => apps);
    const revokeConnectedApp = vi.fn(async (id: string) => { apps = apps.filter((a) => a.id !== id); });
    renderWithProviders(<ConnectedAppsSection />, { api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps, revokeConnectedApp }) });
    const [row] = await screen.findAllByTestId('connected-app');

    fireEvent.click(within(row!).getByRole('button', { name: 'Revoke' }));
    expect(within(row!).getByText('Revoke access for Claude? It stops working immediately.')).toBeInTheDocument();
    expect(revokeConnectedApp).not.toHaveBeenCalled();
    // The other row keeps its own (unconfirmed) Revoke.
    expect(screen.getAllByText(/^Revoke access for/)).toHaveLength(1);

    fireEvent.click(within(row!).getByRole('button', { name: 'Revoke' }));

    await waitFor(() => expect(revokeConnectedApp).toHaveBeenCalledWith('g1'));
    await waitFor(() => expect(screen.getAllByTestId('connected-app')).toHaveLength(1));
    expect(listConnectedApps).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Claude')).toBeNull();
  });

  it('Cancel revokes nothing', async () => {
    const revokeConnectedApp = vi.fn(async () => undefined);
    renderWithProviders(<ConnectedAppsSection />, {
      api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [claude], revokeConnectedApp }),
    });
    const row = await screen.findByTestId('connected-app');

    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }));

    expect(within(row).queryByText(/^Revoke access for/)).toBeNull();
    expect(within(row).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(revokeConnectedApp).not.toHaveBeenCalled();
  });

  it('says so when a revoke fails, and keeps the app listed', async () => {
    const revokeConnectedApp = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<ConnectedAppsSection />, {
      api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [claude], revokeConnectedApp }),
    });
    const row = await screen.findByTestId('connected-app');

    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }));

    expect(await within(row).findByRole('alert')).toHaveTextContent("Couldn't save. Check your connection and try again.");
    expect(within(row).getByText('Claude')).toBeInTheDocument();
  });

  it('an expired grant says to reconnect from Claude and offers Remove instead of Revoke', async () => {
    renderWithProviders(<ConnectedAppsSection />, { api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [claude, lapsed] }) });
    const rows = await screen.findAllByTestId('connected-app');

    expect(within(rows[1]!).getByText('Expired — reconnect from Claude')).toBeInTheDocument();
    expect(within(rows[1]!).getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    expect(within(rows[1]!).queryByRole('button', { name: 'Revoke' })).toBeNull();
    await waitFor(() => expect(within(rows[1]!).getByText('Last used Oct 1, 2026')).toBeInTheDocument());
    // A live grant is unchanged.
    expect(within(rows[0]!).queryByText(/Expired/)).toBeNull();
    expect(within(rows[0]!).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(within(rows[0]!).queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('Remove deletes the expired grant at once (the same DELETE as Revoke) and refetches', async () => {
    let apps = [claude, lapsed];
    const listConnectedApps = vi.fn(async () => apps);
    const revokeConnectedApp = vi.fn(async (id: string) => { apps = apps.filter((a) => a.id !== id); });
    renderWithProviders(<ConnectedAppsSection />, { api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps, revokeConnectedApp }) });
    const rows = await screen.findAllByTestId('connected-app');

    fireEvent.click(within(rows[1]!).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(revokeConnectedApp).toHaveBeenCalledWith('g3'));
    await waitFor(() => expect(screen.getAllByTestId('connected-app')).toHaveLength(1));
    expect(screen.queryByText('Expired — reconnect from Claude')).toBeNull();
  });

  it('says so when a Remove fails, and keeps the expired grant listed', async () => {
    const revokeConnectedApp = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<ConnectedAppsSection />, {
      api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => [lapsed], revokeConnectedApp }),
    });
    const row = await screen.findByTestId('connected-app');

    fireEvent.click(within(row).getByRole('button', { name: 'Remove' }));

    expect(await within(row).findByRole('alert')).toHaveTextContent("Couldn't save. Check your connection and try again.");
    expect(within(row).getByText('Expired — reconnect from Claude')).toBeInTheDocument();
  });

  it("says so when the list can't load, instead of claiming nothing is connected", async () => {
    renderWithProviders(<ConnectedAppsSection />, {
      api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => { throw new Error('boom'); } }),
    });
    expect(await screen.findByText("Couldn't load connected apps.")).toBeInTheDocument();
    expect(screen.queryByText(/No apps are connected/)).toBeNull();
  });
});
