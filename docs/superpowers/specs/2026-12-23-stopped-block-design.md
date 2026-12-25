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
| "Start next" on another task | Kept, however short, and cut at the hand-over (section 3) |
| Its task is completed, backlogged or archived | Kept, however short, with the end Stop gave it (section 3) |
| Unpin, MCP `move_block` | Unchanged: refused when Started. A never-Started one (automatic tracking) can be unpinned: it stays stopped and in place, and "Start next" ends it like any stopped block |

**No plan changes.** The minutes between the press and the end stay the block's, and the rest of the task is still released by the block-end wake-up. Stop's own arithmetic is the owner's; this only says who is working.

**Why a second Stop is refused, not answered 200:** a Stop on an ended block already is, and a stale press after Resume would pause the task again. The web ignores a second press while the first is in flight.

### What sets it

- Stop.
- `endRunningPieces`, the same write used when a task is completed, backlogged or archived, and by "Start next". A block already stopped keeps its first mark. A hand-over marks only blocks it keeps.

### What clears it

- **Start on it** (possible until its end). Its begun minutes are kept in both tracking modes. In automatic tracking it ends the other running blocks, like any Start.
- **A later end that is still ahead** (core `resumesStopped`): a drag, a resize, or a newer edit in Google. A shorter block, one moved earlier, or one made longer once it is all over stays stopped: that corrects the record. (Google edits reach only blocks that have not ended.)
- **A re-plan that moves the row** (`apply.ts`). Only an un-pinned, never-Started row can be moved: stopped in automatic tracking, unpinned, then manual tracking switched on before its end, with no other piece of the task planned (else its key has gone to that piece and the row stays). It is an ordinary piece again, and the mark belongs to the old time.

Resume does not clear it: it frees the rest of the task, not this block.

## 3. "Start next" keeps a stopped block (owner decision 2026-12-23)

A hand-over removes a block begun under 7.5 minutes ago (decision 2026-11-27). **Not one the user stopped: its record stays, however short.** A block ended by the hand-over alone is still removed. The mark tells them apart as it was read before the hand-over; an earlier hand-over marks only blocks it did not find short, and those never become short later. The same in both tracking modes. MCP has no Start or Stop.

**The minutes between the press and the kept end go to the new block.** The stopped block ends where the new one begins and counts its own length from then on, by the usual rule. No minute counts twice, except in the cases under known limits.

| X, stopped | Then Start Y | X | Y begins |
|---|---|---|---|
| Started 09:00, stopped 09:05 (09:00–09:15) | 09:06 | 09:00–09:06 | 09:06: the exact minute, because its snapped start (09:00) would cover X |
| Started 09:08, stopped 09:10 (09:15–09:30) | 09:12 | 09:08–09:15 | 09:15, snapped as usual |

- The exact minute was already automatic tracking's rule for the blocks it keeps; manual tracking now has it too, also for a running block that was never stopped (Started 09:25, so 09:30; the next one Started at 09:33). Before, both stayed whole and counted.
- In the second row X's snapped start lies ahead, where Y begins too. So X is recorded from the minute it was Started (`recordStartMs`), but not over time an ended block already counts. A block X had taken over from, whose end was snapped to 09:15 as well, ends at 09:08.
- Start again on that earlier block, while its end is still ahead, keeps its time. X then stays where it is, after it: its record does not move back into time the other one counts.
- The task's pause stays, as before.
- Google: the row keeps its event, and the pinned pass writes the new times, also when the end is already past.

### Completing, backlogging or archiving its task (owner decision 2026-12-24)

The same rule: a block the user stopped **before** the task leaves the plan keeps its record, however short. A block ended only by that change is still removed when begun under 7.5 minutes ago, and so is one Started again after its Stop. One write covers every path: `PATCH /tasks/:id` (the board move included) and the MCP tools `complete_task`, `update_task` and `move_task_on_board` all go through `updateTask` → `endRunningPieces`. Deleting the task, and the purge of tasks completed over 30 days ago, still take its blocks along.

**Its end stays where Stop put it**, as for a longer stopped block: the change writes Stop's arithmetic again, and so soon after the Stop that gives the same end. Started 09:00, stopped 09:05, completed 09:06 → 09:00–09:15, busy until 09:15 and then counted as 15 minutes. Started 09:08, stopped 09:10, completed 09:11 → 09:15–09:30, still ahead. "Start next" cuts it as above, whatever the task's status.

## 4. Data

- `ScheduledBlock.stoppedAt timestamptz NULL`, migration `20261223000000_block_stopped_at`: one `ADD COLUMN`, no default, no backfill.
- Null, including every row written before the migration, behaves as before.
- Old code ignores the column. After a rollback it does not clear it either: a block stopped by new code and Started again by old code reads as stopped after the next upgrade, until its end.

## 5. Where it shows

- **Web:** the card and top bar move on to the next block. The stopped tile is no longer marked as running, gets its × back, and its detail card offers "Remove from record" and no Stop; its chip reads "Task · Stopped", for good: also once the end has passed. Habits cannot be stopped.
- **"Next:"** (task panel, Priorities rows; approved 2026-12-24): the task's next block that has not begun, so never a running or stopped one, also when its snapped start is still ahead (the stored blocks say so; both pages read the list the top bar already loads). With no such block there is no "Next:". The planner follows the clock; the Priorities page has no clock and catches up on its next render.
- **MCP:** a block view has `stopped: true`. It is left out otherwise, because calendar answers are cut by size.
- **PATCH `/schedule/:id` with a new end** now reads the row once under the lock.

## 6. Known limits

1. A block stopped in automatic tracking without ever being Started, when manual tracking is switched on before its end, goes once it has ended, like every un-started block there, whether its task leaves the plan or not.
2. Start in the very second in which the stopped block begins, or in which the block before it ends, leaves both whole.
3. A stopped block the user had dragged further ahead is like any hand-placed block ahead: Start on another does not touch it, and the two can overlap.
4. Start on a block that has already begun can leave its own start in place: always in automatic tracking, and in manual tracking within its last 7.5 minutes, when the snapped start is not before its end, or on a short block Started again (`isShortStarted`). Time it shares with another block before the press then stays on both. As before this change.
