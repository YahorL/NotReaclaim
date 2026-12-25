import { useEffect, useRef } from 'react';
import type { CalendarEvent, Task } from '../../api/types';
import { Icons } from '../shell/icons';
import { formatDurationShort } from '../lib/duration';
import { blockVariant, type BlockKind } from './blockStyle';
import { dueLabel, priorityToBucket } from '../priorities/priorityBucket';

/** Everything the card shows about the selected block, resolved by the Planner. */
export interface BlockDetail {
  key: string;
  kind: BlockKind;
  source: 'app' | 'google' | null;
  title: string;
  startMs: number;
  endMs: number;
  pinned: boolean;
  started: boolean;
  /** Being worked on now by the tracking mode's rule (isRunningBlock) — Stop applies. */
  running: boolean;
  /** A task block ended early (`stoppedAt`): no longer in progress. */
  stopped?: boolean;
  /**
   * A task block that ran and whose end has passed: a Started one, and with automatic tracking any
   * other too (its time counted; owner decision 2026-12-25). One never Started with manual tracking
   * never ran, so it is not.
   */
  ended?: boolean;
  /** A task block that has ended or was stopped: its Delete removes it from the record (decision 2026-11-30). */
  past?: boolean;
  /** A task block or habit occurrence still to come: its Delete is "Not here" (2026-12-01). */
  future?: boolean;
  taskId: string | null;
  event: CalendarEvent | null;
}

export interface BlockDetailCardProps {
  detail: BlockDetail;
  zone: string;
  /** The block's task, for the priority / due / progress extras. */
  task?: Task | null;
  /** Move focus to the heading on open (the selection came from the keyboard). */
  autoFocus?: boolean;
  onClose: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenEvent: (event: CalendarEvent) => void;
  onOpenHabits: () => void;
  onUnpin?: () => void;
  onStop?: () => void;
  onDelete?: () => void;
  /** Phones: shown inside a Sheet, which brings the surface and the ✕ — the card drops its own. */
  inSheet?: boolean;
  className?: string;
}

const PRIORITY: Record<ReturnType<typeof priorityToBucket>, { label: string; dot: string }> = {
  critical: { label: 'Critical', dot: 'text-pri-crit' },
  high: { label: 'High priority', dot: 'text-pri-high' },
  medium: { label: 'Medium priority', dot: 'text-pri-med' },
  low: { label: 'Low priority', dot: 'text-pri-low' },
};

const time = (ms: number, zone: string) =>
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone }).format(ms);
const longDay = (ms: number, zone: string) =>
  new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: zone }).format(ms);

// 44px on touch: the card is the touch path to every block action (no tile × there).
const ACTION = 'inline-flex h-10 items-center justify-center gap-1.5 rounded-pill px-4 text-[14px] font-medium coarse:h-11';

/**
 * Detail card for the selected planner block (spec §5.4), shown atop the side column. The primary
 * action opens the existing editor (TaskDrawer / EventDrawer) or the Habits page; Google meetings
 * have none — they are read-only here. Secondary actions per the §3 matrix: Stop alone for a
 * running block; otherwise Unpin for a pinned one that was never Started, and Delete ("Remove from
 * record" for a past task block, "Not here" for one still to come). On a touch screen the tiles
 * have no × (2026-12-19), so the card offers Delete wherever the tile's × would: beside Unpin, and
 * on a Google meeting too (its × deletes the event).
 */
export function BlockDetailCard({
  detail, zone, task = null, autoFocus = false, onClose, onOpenTask, onOpenEvent, onOpenHabits, onUnpin, onStop, onDelete, inSheet = false, className = '',
}: BlockDetailCardProps) {
  // A piece running without a Start (automatic tracking) is in progress too.
  const v = blockVariant({
    kind: detail.kind, source: detail.source, pinned: detail.pinned, started: detail.running || detail.started, stopped: detail.stopped, ended: detail.ended,
  });
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (autoFocus) headingRef.current?.focus({ preventScroll: true });
  }, [autoFocus, detail.key]);

  const isEvent = detail.event !== null;
  const isHabit = !isEvent && detail.taskId === null;
  const stop = !v.locked && detail.running && onStop
    ? { label: 'Stop', testId: 'detail-stop', icon: <Icons.stop size={14} />, run: onStop, danger: true, ariaLabel: undefined }
    : null;
  const unpin = !v.locked && detail.pinned && !detail.started && onUnpin
    ? { label: 'Unpin', testId: 'detail-unpin', icon: <Icons.pin size={14} />, run: onUnpin, danger: false, ariaLabel: undefined }
    : null;
  // A Google meeting's Delete removes it from Google Calendar (the Planner asks first); "Not here"
  // carries the tile ×'s full name, the card being the only touch path to it.
  const removeLabel = v.locked ? 'Delete from Google Calendar' : detail.past ? 'Remove from record' : detail.future ? 'Not here' : 'Delete';
  const remove = onDelete
    ? { label: removeLabel, testId: 'detail-delete', icon: <Icons.close size={14} />, run: onDelete, danger: true, ariaLabel: removeLabel === 'Not here' ? 'Not here — plan this elsewhere' : undefined }
    : null;
  // A running block has no × either (Stop keeps the time worked).
  const secondary = stop ? [stop] : [unpin, remove].filter((a) => a !== null);
  const bucket = task ? priorityToBucket(task.priority) : null;
  const spent = task?.spentMs ?? 0;

  return (
    <section
      data-testid="block-detail-card"
      data-kind={detail.kind}
      data-locked={v.locked}
      aria-labelledby="block-detail-title"
      className={`flex shrink-0 flex-col gap-4 ${inSheet ? 'px-3 pb-3' : 'glass rounded-panel p-5'} ${className}`}
    >
      <div className="flex items-start justify-between gap-3">
        <span data-testid="detail-chip" className="chip">
          {v.icon === 'lock' && <Icons.lock size={12} />}
          {v.icon === 'pin' && <Icons.pin size={12} />}
          {v.chip}
        </span>
        {!inSheet && (
          <button
            type="button"
            aria-label="Close details"
            onClick={onClose}
            className="btn-glass flex h-9 w-9 shrink-0 items-center justify-center rounded-full"
          >
            <Icons.close size={16} />
          </button>
        )}
      </div>

      <div>
        <h2 id="block-detail-title" ref={headingRef} tabIndex={-1} className="text-[28px] font-medium leading-tight tracking-[-0.01em] text-fg outline-none [overflow-wrap:anywhere]">
          {detail.title}
        </h2>
        <p className="mt-1 text-[14px] text-fg-2">{longDay(detail.startMs, zone)}</p>
      </div>

      {/* The time range gets the wider tile so "12:45 PM – 10:15 PM" stays on one line. */}
      <div className="grid grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] gap-2.5">
        <div className="glass-card rounded-card px-3.5 py-2.5">
          <div className="text-[12px] text-fg-2">Time</div>
          <div data-testid="detail-time" className="mt-0.5 whitespace-nowrap text-[14px] font-medium tabular-nums text-fg">{time(detail.startMs, zone)} – {time(detail.endMs, zone)}</div>
        </div>
        <div className="glass-card rounded-card px-3.5 py-2.5">
          <div className="text-[12px] text-fg-2">Duration</div>
          <div data-testid="detail-duration" className="mt-0.5 text-[14px] font-medium tabular-nums text-fg">{formatDurationShort(detail.endMs - detail.startMs)}</div>
        </div>
      </div>

      {task && bucket && (
        <div data-testid="detail-task-extras" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-fg-2">
          <span className="flex items-center gap-1.5">
            <span aria-hidden="true" className={`h-2 w-2 rounded-full bg-current shadow-[0_0_8px_currentColor] ${PRIORITY[bucket].dot}`} />
            {PRIORITY[bucket].label}
          </span>
          <span>{dueLabel(task.dueBy, zone) ?? 'No deadline'}</span>
          <span className="tabular-nums">{formatDurationShort(spent)} spent · {formatDurationShort(Math.max(0, task.durationMs - spent))} left</span>
        </div>
      )}

      {v.locked && <p className="text-[13px] text-fg-2">Synced from Google Calendar — edit it there.</p>}

      {(!v.locked || secondary.length > 0) && (
        <div className="flex flex-wrap gap-2">
          {!v.locked && (
            isEvent ? (
              <button type="button" data-testid="detail-open" onClick={() => onOpenEvent(detail.event!)} className={`btn-accent ${ACTION}`}>Open event</button>
            ) : isHabit ? (
              <button type="button" data-testid="detail-open" onClick={onOpenHabits} className={`btn-accent ${ACTION}`}>Open habits</button>
            ) : (
              <button type="button" data-testid="detail-open" onClick={() => onOpenTask(detail.taskId!)} className={`btn-accent ${ACTION}`}>Open task</button>
            )
          )}
          {secondary.map((a) => (
            <button key={a.testId} type="button" data-testid={a.testId} aria-label={a.ariaLabel} onClick={a.run} className={`btn-glass ${ACTION} ${a.danger ? 'text-danger' : ''}`}>
              {a.icon} {a.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
