# Stopped blocks (`ScheduledBlock.stoppedAt`) — design (as built)

**Status:** built on `feat/block-stopped-at` (base `59b762b`).

**Builds on:** `2026-12-05-pause-after-stop-design.md` (Stop, the running rule), `2026-11-30-started-tiles-design.md` (DELETE and Start rules).

## 1. The problem

Stop keeps at least 15 minutes and rounds to the nearest quarter, so a block's end can still lie some minutes ahead after it: Started 09:00, Stop at 09:05 → 09:00–09:15. Nothing on the block said it was stopped, so until 09:15 the server and the web treated it as running:

- the Next-up card said "Now · until 9:15 AM · Stop" while the task said "Paused until 9:45 AM";
- a second Stop answered 200, and DELETE was refused with "This block is running";
- completing a task left the same tail: a running block of a completed task.

`Task.pausedUntil` cannot stand in for it: some Stops set no pause, and Resume clears it.

## 2. The rule

**A stopped block is not running, but it still takes up its time until its end.**

| Question | Stopped, end still ahead |
|---|---|
| Running (core `isStoppable`, web `isRunningBlock`, both tracking modes) | No |
| Stop | 400 "This block is not running, so there is nothing to stop.", nothing written |
| DELETE | Removes it from the record, as for a past block: no "not here" marker, re-planned at once. The web asks first |
| Busy time, coverage of its task, holding its task (`assemble.ts`), the block-end wake-up | Unchanged: until its end |
| Time spent (`computeSpentMs`) | Unchanged: its whole length, once it has ended |
| "Start next" on another task | Unchanged: ends or removes it at the hand-over, or both would count |
| Unpin, MCP `move_block` | Unchanged: refused when Started |

**No plan changes.** The minutes between the press and the end stay the block's, and the rest of the task is still released by the block-end wake-up. Stop's own arithmetic is the owner's; this only says who is working.

**Why a second Stop is refused, not answered 200:** a Stop on an ended block already is, and a stale press after Resume would pause the task again. The web ignores a second press while the first is in flight.

### What sets it

- Stop.
- `endRunningPieces`, the same write used when a task is completed, backlogged or archived, and by "Start next". A block already stopped keeps its first mark.

### What clears it

- **Start on it** (possible until its end). Its begun minutes are kept in both tracking modes. In automatic tracking it ends the other running blocks, like any Start.
- **A later end** (core `resumesStopped`): a drag, a resize, or a newer edit in Google. A shorter block, or one moved earlier, stays stopped: that corrects the record.
- **A re-plan that moves the row** (`apply.ts`). Only an un-pinned, never-Started row can be moved: stopped in automatic tracking, unpinned, then manual tracking switched on before its end, with no other piece of the task planned (else its key has gone to that piece and the row stays). It is an ordinary piece again, and the mark belongs to the old time.

Resume does not clear it: it frees the rest of the task, not this block.

## 3. Data

- `ScheduledBlock.stoppedAt timestamptz NULL`, migration `20261223000000_block_stopped_at`: one `ADD COLUMN`, no default, no backfill.
- Null, including every row written before the migration, behaves as before.
- Old code ignores the column. After a rollback it does not clear it either: a block stopped by new code and Started again by old code reads as stopped after the next upgrade, until its end.

## 4. Where it shows

- **Web:** the card and top bar move on to the next block. The stopped tile is no longer marked as running, gets its × back, and its detail card offers "Remove from record" and no Stop; its chip reads "Task · Pinned".
- **MCP:** a block view has `stopped: true`. It is left out otherwise, because calendar answers are cut by size.
- **PATCH `/schedule/:id` with a new end** now reads the row once under the lock.

## 5. Known limits

1. "Start next" within 7.5 minutes of a stopped block's beginning still deletes it, as before.
2. The planner's task panel can still say "Next: Today 9:00 AM" for a stopped block: it takes the earliest block of the plan preview, which includes blocks already begun.
