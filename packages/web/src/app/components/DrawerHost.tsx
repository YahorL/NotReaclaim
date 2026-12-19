import type { ReactElement, ReactNode, Ref, RefObject } from 'react';
import { Sheet } from './Sheet';

/**
 * The desktop drawer slot: right edge, top aligned with the shell's content area. AppShell
 * measures that top into `--drawer-top` (the header wraps onto two rows below ~1150px, and the
 * Google banner can sit above the content too); 120px is the one-row header's value, used before
 * the first measurement and wherever a page renders without the shell.
 */
export const DESKTOP_DRAWER_SLOT = 'fixed right-3 top-[var(--drawer-top,120px)]';

export interface DrawerHostProps {
  /** Below md: host the drawer in a full-screen Sheet instead of the desktop panel slot. */
  compact: boolean;
  /** Accessible name for the compact sheet, e.g. "Edit task". */
  label: string;
  onClose: () => void;
  /** Literal Tailwind class string for the desktop host element (JIT-visible at the call site). */
  desktopClass: string;
  /** Ref to the desktop host element (unused on compact, where the Sheet owns focus). */
  hostRef?: Ref<HTMLDivElement>;
  /** Compact only: where the Sheet returns focus on close (default: whatever was focused at open). */
  restoreTo?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * One host, two shells. At md+ the drawer keeps the exact wrapper it has always had; below md it
 * becomes a full-screen Sheet, which brings the backdrop, the ✕, Escape, the focus trap and the
 * modal z-tier with it. The drawer element itself is built once by the caller and handed to
 * whichever shell renders it — never duplicated per branch.
 *
 * KNOWN PROPERTY, deliberately not fixed: the two branches are different element types at the
 * same tree position, so flipping `compact` (rotating a phone across the 768px breakpoint with a
 * drawer open) unmounts the drawer and mounts a fresh one. The drawers (task, event, habit) seed
 * their fields once at mount, so unsaved edits are lost.
 *
 * Every fix costs more than the bug. Keeping the child at a stable tree position means one
 * wrapper whose chrome toggles, which requires splitting Sheet into backdrop/header/body pieces
 * and re-wiring its focus trap, `aria-modal`, Escape handling and click-through guard around a
 * body it no longer owns — a real risk of regressing the modal behaviour on every phone, to
 * rescue a form across a rotation. A portal into a per-branch host does not help either: React
 * re-creates a portal whose container changes. Lifting the drawer state into every caller is
 * invasive and buys the same narrow case. So: the desktop tree stays as it is, the compact tree
 * keeps the real Sheet, and a rotation mid-edit re-seeds the form.
 */
export function DrawerHost({ compact, label, onClose, desktopClass, hostRef, restoreTo, children }: DrawerHostProps): ReactElement {
  if (compact) {
    return <Sheet label={label} onClose={onClose} fullScreen scrollBody restoreTo={restoreTo}>{children}</Sheet>;
  }
  return <div ref={hostRef} className={desktopClass}>{children}</div>;
}
