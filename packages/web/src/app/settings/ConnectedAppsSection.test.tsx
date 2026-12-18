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
  createdAt: '2026-11-26T23:30:00.000Z', lastUsedAt: '2026-11-28T09:00:00.000Z',
};
const inspector: ConnectedApp = {
  id: 'g2', clientName: 'Custom client', clientHost: 'local-inspector',
  createdAt: '2026-11-20T12:00:00.000Z', lastUsedAt: null,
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

  it("says so when the list can't load, instead of claiming nothing is connected", async () => {
    renderWithProviders(<ConnectedAppsSection />, {
      api: fakeApiClient({ getSettings: zoneSettings, listConnectedApps: async () => { throw new Error('boom'); } }),
    });
    expect(await screen.findByText("Couldn't load connected apps.")).toBeInTheDocument();
    expect(screen.queryByText(/No apps are connected/)).toBeNull();
  });
});
