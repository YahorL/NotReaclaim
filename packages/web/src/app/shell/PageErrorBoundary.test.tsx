import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { Link, Route, Routes, useSearchParams } from 'react-router';
import { PageErrorBoundary } from './PageErrorBoundary';
import { renderWithProviders } from '../../test/fakes';

function Broken(): never {
  throw new Error('secret detail');
}

/** The shell's shape: navigation outside the boundary, the page inside it. */
function Harness() {
  return (
    <>
      <nav><Link to="/ok">Other page</Link><Link to="/broken">Broken page</Link></nav>
      <PageErrorBoundary>
        <Routes>
          <Route path="/broken" element={<Broken />} />
          <Route path="/ok" element={<p>all good</p>} />
        </Routes>
      </PageErrorBoundary>
    </>
  );
}

describe('PageErrorBoundary', () => {
  // React reports every caught render error on console.error.
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('replaces a crashed page with an alert, without the error itself, and focuses Reload', () => {
    renderWithProviders(<Harness />, { initialEntries: ['/broken'] });
    expect(screen.getByRole('alert')).toHaveTextContent("Something went wrong and this page can't be shown.");
    expect(screen.queryByText(/secret detail/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Other page' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload page' })).toHaveFocus();
  });

  it('leaves focus on the link that opened the crashed page', () => {
    renderWithProviders(<Harness />, { initialEntries: ['/ok'] });
    const link = screen.getByRole('link', { name: 'Broken page' });
    link.focus();
    fireEvent.click(link);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(link).toHaveFocus();
  });

  it('opening another page recovers', () => {
    renderWithProviders(<Harness />, { initialEntries: ['/broken'] });
    fireEvent.click(screen.getByRole('link', { name: 'Other page' }));
    expect(screen.getByText('all good')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a query change on the same page does not remount it (Settings drops ?googleError= this way)', () => {
    function Page() {
      const [, setParams] = useSearchParams();
      return <><input aria-label="draft" /><button onClick={() => setParams({ q: '1' })}>query</button></>;
    }
    renderWithProviders(<PageErrorBoundary><Page /></PageErrorBoundary>);
    const draft = screen.getByLabelText('draft');
    fireEvent.click(screen.getByRole('button', { name: 'query' }));
    expect(screen.getByLabelText('draft')).toBe(draft);
  });

  it('Reload page reloads the document', () => {
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    renderWithProviders(<Harness />, { initialEntries: ['/broken'] });
    fireEvent.click(screen.getByRole('button', { name: 'Reload page' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
