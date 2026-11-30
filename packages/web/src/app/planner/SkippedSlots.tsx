import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { useSkippedSlotsQuery, useUndoNotHereMutation } from '../../api/queries';
import type { SkippedSlot } from '../../api/types';
import { useRerenderAt } from '../lib/useRerenderAt';
import { useToast } from '../shell/ToastProvider';
import { WARNING_TOAST_MS } from '../shell/PlannerWriteFeedback';
import { Icons } from '../shell/icons';
import { TIME_LOCALE, formatHm } from './weekModel';

/** Same words as the 8-second toast's failed Undo (Planner's `UNDO_FAILED_TEXT`). */
export const SKIPPED_UNDO_FAILED_TEXT = "Couldn't put it back in the plan.";
export const SKIPPED_UNDO_DONE_TEXT = 'Put back in the plan';

function dayLabel(ms: number, zone: string): string {
  return new Date(ms).toLocaleDateString(TIME_LOCALE, { weekday: 'short', month: 'short', day: 'numeric', timeZone: zone });
}

/** "Mon, Jan 5 · 9:00 AM – 10:00 AM" in `zone`; a slot across midnight names the end's day too. */
export function skippedRangeLabel(s: Pick<SkippedSlot, 'startsAt' | 'endsAt'>, zone: string): string {
  const start = Date.parse(s.startsAt);
  const end = Date.parse(s.endsAt);
  const startDay = dayLabel(start, zone);
  const endDay = dayLabel(end, zone);
  const endPart = endDay === startDay ? formatHm(end, zone) : `${endDay} · ${formatHm(end, zone)}`;
  return `${startDay} · ${formatHm(start, zone)} – ${endPart}`;
}

export interface SkippedSlotsProps {
  /** The clock, read on every render (a passed slot drops out without a refetch). */
  now: () => number;
  /** `settings.timezone` (the Planner's resolved zone). */
  zone: string;
  /** Where focus goes when Undo takes the last entry (and with it the whole row) away. */
  onEmptied?: () => void;
  className?: string;
}

/**
 * "Skipped (n)": the "not here" slots still ahead, each with an Undo, so a skip can be taken back
 * after the 8-second toast has gone (spec 2026-12-02-skipped-slots-design.md). A disclosure, closed
 * by default; nothing at all when nothing is skipped. Not a live region (the Unscheduled card above
 * is one): the toast announces what an Undo did.
 */
export function SkippedSlots({ now, zone, onEmptied, className = '' }: SkippedSlotsProps) {
  const nowMs = now();
  const query = useSkippedSlotsQuery();
  const undo = useUndoNotHereMutation();
  const toast = useToast();
  const listId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  // Undone here and not answered with an error: hidden at once, before the refetch drops them.
  const [undone, setUndone] = useState<ReadonlySet<string>>(() => new Set());

  const ahead = (query.data?.slots ?? []).filter((s) => Date.parse(s.endsAt) > nowMs);
  const visible = ahead.filter((s) => !undone.has(s.id));
  const nextEnd = ahead.length > 0 ? Math.min(...ahead.map((s) => Date.parse(s.endsAt))) : null;
  useRerenderAt(nextEnd, nowMs);

  // Emptied for good (the server no longer lists them, or they passed): the next skip starts
  // closed. Not while an Undo is only pending — a failed one brings its entry back where it was.
  const gone = ahead.length === 0;
  useEffect(() => { if (gone) setExpanded(false); }, [gone]);

  if (visible.length === 0) return null;

  const onUndo = (id: string) => {
    setUndone((prev) => new Set(prev).add(id));
    // The Undo button goes with its entry: keep focus on the disclosure, or — the row going too —
    // hand it to the caller, rather than dropping it on the page.
    if (visible.length > 1) toggleRef.current?.focus();
    else onEmptied?.();
    // mutateAsync, not mutate's callbacks: those fire only for the latest call, and two Undos in a
    // row must each hear their own answer.
    undo.mutateAsync(id).then(
      () => toast.show(SKIPPED_UNDO_DONE_TEXT, { icon: 'check' }),
      (err: unknown) => {
        // 404: no marker left — already undone (the toast's Undo, another tab) or its slot passed.
        // That is what Undo wanted, so it stays gone, quietly; the mutation refetches the list.
        if (err instanceof ApiError && err.status === 404) return;
        setUndone((prev) => { const next = new Set(prev); next.delete(id); return next; });
        toast.show(SKIPPED_UNDO_FAILED_TEXT, { icon: 'warning', durationMs: WARNING_TOAST_MS });
      },
    );
  };

  return (
    <div data-testid="skipped-slots" className={`shrink-0 px-1 ${className}`}>
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1 rounded-md text-[13px] text-fg-2 hover:text-fg"
      >
        {expanded ? <Icons.chevDown size={14} /> : <Icons.chevRight size={14} />}
        Skipped ({visible.length})
      </button>
      {expanded && (
        <div id={listId} data-testid="skipped-list" className="glass mt-1.5 max-h-56 overflow-y-auto rounded-panel px-4 py-3">
          <p className="mb-2 text-[13px] text-fg-2">Undo puts it back in the plan — it may land in the same slot if that time is still free.</p>
          <ul className="flex flex-col gap-1.5">
            {visible.map((s) => {
              const when = skippedRangeLabel(s, zone);
              return (
                <li key={s.id} className="flex min-w-0 items-center gap-3 text-[14px]">
                  <span className="min-w-0 flex-1 truncate">
                    <span className="text-fg">{s.title}</span>
                    <span className="text-fg-2"> · {when}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Undo: ${s.title}, ${when}`}
                    onClick={() => onUndo(s.id)}
                    className="chip shrink-0 border-accent-line text-accent-fg hover:bg-accent/10"
                  >
                    Undo
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
