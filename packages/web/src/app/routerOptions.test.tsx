import { afterEach, describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { BrowserRouter, Link, Route, Routes } from 'react-router';
import { ROUTER_OPTIONS } from './routerOptions';

describe('ROUTER_OPTIONS', () => {
  afterEach(() => {
    // Leave the worker's jsdom URL where the next test expects it.
    window.history.replaceState(null, '', '/');
  });

  it('commits a Link navigation before the next macrotask (no startTransition)', async () => {
    window.history.replaceState(null, '', '/');
    const { unmount } = render(
      <BrowserRouter {...ROUTER_OPTIONS}>
        <Link to="/settings">go</Link>
        <Routes>
          <Route path="/" element={<h1>Planner</h1>} />
          <Route path="/settings" element={<h1>Settings</h1>} />
        </Routes>
      </BrowserRouter>,
    );
    // A native click outside act(): RTL's fireEvent/waitFor act-flush transitions and would hide them.
    const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prev = g.IS_REACT_ACT_ENVIRONMENT;
    g.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      screen.getByRole('link', { name: 'go' }).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await Promise.resolve();
      expect(screen.getByRole('heading').textContent).toBe('Settings');
    } finally {
      g.IS_REACT_ACT_ENVIRONMENT = prev;
      // Unmount here, with the act flag restored, so a pending transition (the failing case) cannot
      // render into the next test.
      unmount();
    }
  });
});
