import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePrefersReducedMotion } from '../../theme/usePrefersReducedMotion';
import { Icons } from './icons';

/** Enter + hold + exit, matching `--dur-toast` (the `animate-toast` keyframe length). */
export const TOAST_MS = 2400;

export type ToastIcon = 'lock' | 'check' | 'warning';

export interface ToastOptions {
  icon?: ToastIcon;
  /** How long it stays (default TOAST_MS). Longer messages (warnings) ask for more. */
  durationMs?: number;
  /** One button in the toast (e.g. Undo): pressing it runs `onClick` and dismisses the toast. */
  action?: { label: string; onClick: () => void };
}

export interface ToastApi {
  /** Show `text` now, replacing any toast on screen. */
  show: (text: string, opts?: ToastOptions) => void;
  /**
   * Anchor the visible pill in a caller's container (the Planner's calendar panel, P4) instead
   * of the viewport; null restores the default. Use as a ref callback. The live region stays in
   * the shell either way, so screen readers announce identically.
   */
  setAnchor: (el: HTMLElement | null) => void;
}

// Outside a provider (pages rendered bare in tests) a toast is a silent no-op, not a crash.
const NOOP: ToastApi = { show: () => {}, setAnchor: () => {} };
const ToastContext = createContext<ToastApi>(NOOP);

export function useToast(): ToastApi {
  return useContext(ToastContext);
}

interface Current { key: number; text: string; icon: ToastIcon | null; durationMs: number; action: ToastOptions['action'] | null }

/**
 * Shell-level toast: one at a time (newest replaces), auto-cleared after 2.4s, in an
 * always-mounted `role=status` region bottom-centre of the viewport, above the mobile tab bar.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<Current | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);
  const reduced = usePrefersReducedMotion();

  const show = useCallback((text: string, opts?: ToastOptions) => {
    if (timer.current) clearTimeout(timer.current);
    seq.current += 1;
    const durationMs = opts?.durationMs ?? TOAST_MS;
    setCurrent({ key: seq.current, text, icon: opts?.icon ?? null, durationMs, action: opts?.action ?? null });
    timer.current = setTimeout(() => { timer.current = null; setCurrent(null); }, durationMs);
  }, []);

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const api = useMemo<ToastApi>(() => ({ show, setAnchor }), [show]);

  const Icon = current?.icon === 'lock' ? Icons.lock : current?.icon === 'check' ? Icons.check : current?.icon === 'warning' ? Icons.warning : null;
  // Keyed per show(), so a replacement restarts the enter animation. Under reduced motion the
  // keyframe is left off entirely: it ends at opacity 0, and the kill switch would collapse it
  // to that end state at once, hiding the text.
  // A longer toast keeps the enter / exit speed and holds longer (`toast-long`, stretched to it).
  const long = current !== null && current.durationMs !== TOAST_MS;
  const pill = current && (
    <span
      key={current.key}
      data-testid="toast"
      data-icon={current.icon ?? undefined}
      data-animated={!reduced}
      data-duration={current.durationMs}
      className={reduced ? 'toast' : long ? 'toast animate-toast-long' : 'toast animate-toast'}
      style={!reduced && long ? { animationDuration: `${current.durationMs}ms` } : undefined}
    >
      {Icon && <Icon size={15} />}
      {current.text}
      {current.action && (
        <button
          type="button"
          // The region is pointer-events-none (it must never block the page); the button opts back in.
          className="pointer-events-auto ml-2 rounded-pill px-2 py-0.5 font-medium text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
          onClick={() => {
            const run = current.action!.onClick;
            if (timer.current) { clearTimeout(timer.current); timer.current = null; }
            setCurrent(null);
            run();
          }}
        >
          {current.action.label}
        </button>
      )}
    </span>
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        data-testid="toast-region"
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed inset-x-0 bottom-[calc(72px_+_env(safe-area-inset-bottom))] z-[70] flex justify-center px-4 md:bottom-8"
      >
        {anchor ? current && <span className="sr-only">{current.text}</span> : pill}
      </div>
      {anchor && pill && createPortal(pill, anchor)}
    </ToastContext.Provider>
  );
}
