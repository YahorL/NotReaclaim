import { Component, useEffect, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';

/** Shown in place of what crashed (`what`: its name). Reload starts from fresh data and a fresh build. */
function CrashCard({ what }: { what: string }) {
  const reloadRef = useRef<HTMLButtonElement>(null);
  // The crash took the focused control with it: put focus on the way out. Focus that is still
  // somewhere (the nav link that opened this page) stays there; the alert announces either way.
  useEffect(() => {
    if (document.activeElement === document.body) reloadRef.current?.focus();
  }, []);
  return (
    <div role="alert" className="glass flex flex-wrap items-center gap-3 rounded-panel px-4 py-3 text-[14px]">
      <span className="text-danger">Something went wrong and {what} can't be shown.</span>
      <button ref={reloadRef} type="button" onClick={() => window.location.reload()} className="btn-glass h-9 rounded-pill px-4 text-[13px] font-medium">Reload page</button>
    </div>
  );
}

class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }, { crashed: boolean }> {
  state = { crashed: false };

  static getDerivedStateFromError() {
    return { crashed: true };
  }

  render() {
    return this.state.crashed ? this.props.fallback : this.props.children;
  }
}

/**
 * Keeps a page's render crash inside the content area: the shell around it (navigation, top bar)
 * stays usable, and opening another page starts clean (keyed by path). React logs the error itself.
 */
export function PageErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <Boundary key={pathname} fallback={<div className="p-4 md:px-1 md:pt-0"><CrashCard what="this page" /></div>}>
      {children}
    </Boundary>
  );
}

/**
 * The last resort, around everything main.tsx renders: a crash in the shell, on the signed-out pages
 * or in a provider shows a message instead of a blank page. It uses nothing from the app but its
 * styles (the theme is an attribute on <html>), so it renders whatever crashed.
 */
export function AppErrorBoundary({ children }: { children: ReactNode }) {
  return (
    <Boundary fallback={<main className="flex min-h-dvh items-center justify-center bg-page p-4"><CrashCard what="NotReclaim" /></main>}>
      {children}
    </Boundary>
  );
}
