import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';

// A crash above the app itself: even the providers are inside the outer boundary.
vi.mock('./auth/AuthContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth/AuthContext')>()),
  AuthProvider: () => { throw new Error('secret detail'); },
}));

// Never rendered here; the real one would make importing main load every page.
vi.mock('./app/App', () => ({ App: () => null }));

describe('main', () => {
  it('shows a message with Reload instead of a blank page when a provider crashes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {}); // React reports every caught render error
    document.body.innerHTML = '<div id="root"></div>';
    await import('./main');
    expect(await screen.findByRole('alert')).toHaveTextContent("Something went wrong and NotReclaim can't be shown.");
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument();
    expect(screen.queryByText(/secret detail/)).toBeNull();
  }, 60_000);
});
