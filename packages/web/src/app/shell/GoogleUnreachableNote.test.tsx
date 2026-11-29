import { describe, it, expect, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { GoogleUnreachableNote } from './GoogleUnreachableNote';

describe('GoogleUnreachableNote', () => {
  it('renders nothing while the status is unknown', () => {
    renderWithProviders(<GoogleUnreachableNote />, { api: fakeApiClient({ getGoogleStatus: () => new Promise(() => {}) }) });
    expect(screen.queryByTestId('google-unreachable-note')).toBeNull();
  });

  it.each([
    ['a reachable Google', { connected: true, brokenAt: null, unreachableSince: null }],
    ['an older server (no field)', { connected: true, brokenAt: null }],
    ['no Google account', { connected: false, brokenAt: null, unreachableSince: null }],
    ['a broken connection (the red banner takes priority)', { connected: true, brokenAt: '2026-11-29T07:00:00.000Z', unreachableSince: '2026-11-29T08:00:00.000Z' }],
  ])('renders nothing for %s', async (_n, status) => {
    const getGoogleStatus = vi.fn(async () => status);
    renderWithProviders(<><GoogleUnreachableNote /><span data-testid="probe" /></>, { api: fakeApiClient({ getGoogleStatus }) });
    // Wait until the status has been fetched and rendered with, not just the first (empty) render.
    await waitFor(() => expect(getGoogleStatus).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('google-unreachable-note')).toBeNull();
  });

  it('says calmly that changes will sync when Google is back (a status, not an alert)', async () => {
    renderWithProviders(<GoogleUnreachableNote />, {
      api: fakeApiClient({ getGoogleStatus: async () => ({ connected: true, brokenAt: null, unreachableSince: '2026-11-29T08:10:00.000Z' }) }),
    });
    const note = await screen.findByTestId('google-unreachable-note');
    expect(note).toHaveAttribute('role', 'status');
    expect(note).toHaveTextContent("Google Calendar can't be reached — changes will sync when it's back");
    expect(screen.queryByRole('button')).toBeNull(); // nothing to do
  });
});
