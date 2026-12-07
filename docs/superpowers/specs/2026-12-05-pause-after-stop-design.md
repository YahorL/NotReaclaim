# Pause after Stop — design (as built)

**Status:** built on `feat/pause-after-stop` (base `2860302`).

**Follow-up from:** owner decision Q3 of 2026-11-28 (`2026-11-28-replan-after-started-design.md`): "after Stop the rest may be planned right away; a pause after an explicit Stop is a possible follow-up".

**Options considered:** a design note kept outside the repo compared three designs; this is design A, the one the owner chose: a per-task pause instant that clips the task's windows.

## 1. Owner decisions (2026-12-05)

| # | Question | Decision |
|---|---|---|
| Q1 | When you press Stop on a task, what waits? | **Only that task.** Other tasks may use the freed time. |
| Q2 | How long? | **30 minutes.** |
| Q3 | Does a block that simply runs to its planned end pause too? | **No.** Only Stop pauses. |
| Q4 | If the wait makes a dated task late? | **It waits anyway.** The usual amber "can't fit" warning shows. |
| Q5 | How does the wait end early? | **Start on any part of the task, or a "Resume now" button.** |
| Q6 | Stop on a running block that was never Started (automatic tracking)? | **Pauses too.** |

Also decided: Stop refuses a block that is not running.

Review round (2026-12-06):

| # | Question | Decision |
|---|---|---|
| A | Stop that does not shorten the block (the snapped end is the planned end, e.g. Stop in the last 7.5 minutes)? | ~~**No pause**, no "paused" toast. Later parts stay where they are.~~ Replaced by A′ (2026-12-07) below. |
| B | Stop that leaves the task nothing to plan (time left ≤ 0 after it)? | **No pause**, no toast, no "Paused until" line. The toast follows what the server did, not a guess. |
| C | A part the user places by hand inside the 30 minutes? | **It stays, runs and counts** (current behaviour, now pinned by tests). |
| D | Completing, backlogging or archiving a paused task? | **Ends the pause.** Reopening plans it straight away; the UI shows no pause for a task out of the plan. |

Follow-up (2026-12-07), **replacing A's "shortened" test:**

| # | Question | Decision |
|---|---|---|
| A′ | When does Stop pause? | When pressed **more than 5 minutes** before the block's planned end (its end before the Stop's write), whether or not the block gets shorter. Exactly 5 minutes before, or later, does not pause. Why: Stop cannot shorten a block of 15 minutes or less (the 15-minute floor), so a task planned in 15-minute pieces never paused — Start 09:00, Stop 09:02 on 09:00–09:15, and the next piece counted at 09:15 straight away. |

Also, from the review of that round: a task already out of the plan (a Complete that raced the Stop) is never paused, and B counts the parts the user has already placed by hand ahead (below).

## 2. The problem it fixes

Before this change, Stop ended the block and the replan put the rest of the task straight back:
- In automatic tracking with the default task buffer of 0, the rest landed **at the moment of the Stop**, began at once, counted as tracked time, and the top bar showed "Now · X" again.
- In manual tracking the rest sat at the now-line, sliding forward until it was Started.

## 3. The rule

### Stop (`POST /schedule/:id/stop`)

**Only a running block can be stopped.**
- "Running" is core `isStoppable(block, now, requireStartToTrack)`, the web's own rule for the tracking mode (`currentOrNext.ts` `isRunningBlock`):
  - both modes: a Started block that has not ended. It may begin up to 7.5 minutes ahead, because Start snaps to the nearest quarter;
  - automatic tracking also: a block that has begun and not ended, Started or not (it counts by itself).
  - In manual tracking a begun block that was never Started never counts, so there is nothing to stop. The owner's Q6 was about automatic tracking only.
- So the web never offers Stop on a block the server refuses: the planner's detail card, the top bar and the Next-up card show Stop only for a block running by that same rule.
- Everything else gets **400** "This block is not running, so there is nothing to stop.": a block still to come, one that has already ended (including one ending exactly now), and in manual tracking a begun block never Started.
  - Nothing is written, announced or re-planned.
  - Before, such a Stop answered 200: it pinned an ended block, and it cut a future block to start + 15 minutes. Only the API could reach that.
- Unchanged: 404 for an unknown block, 400 for a non-task block.

**The write.** Under the user lock, with the arrival clock:
- The block ends at `stopBlockEndMs`, as before: round15(now), never before start + 15 minutes, never after its end. It is pinned.
- Whether the task pauses is core `stopPauseFor`, decided from the rows as they were before the write:
  - **A′:** pressed 5 minutes or less before the block's planned end (`STOP_PAUSE_LEAD_MS`; strictly more pauses): no pause. An earlier pause, if any, is left as it is. With 15-minute snapping, Stop more than 5 but at most 7.5 minutes before the end does not move the end, and still pauses.
  - **Off the plan:** a task already completed, backlogged or archived (a Complete that raced the Stop) is not paused.
  - **B:** nothing of the task is left to plan after the Stop: no pause, and an earlier pause still stored is cleared. "Left to plan" is counted as planning counts it:
    - the duration;
    - minus spent by the task view's rule (`computeSpentMs` in the current tracking mode over the task's other finished blocks);
    - minus the stopped block at its new length. It always counts: Stop only accepts a block that counts in the current mode. It counts even when its new end is still ahead (the 15-minute floor);
    - minus the full length of the task's other pinned, Started or (automatic tracking) running parts that have not ended — the parts the user has already placed by hand ahead. Beyond the planning horizon only a Started part counts, as in planning: a part merely pinned out there is not read by planning, so it covers nothing (the rest is planned now, so it waits). One predicate decides this for both: core `spent.ts` `coversTaskTime`. So a 1-hour task Started 09:00–10:00 with its rest dragged onto 11:00–11:45, Stopped at 09:15, is not paused: there is nothing to wait for.
  - B and the off-plan rule apply whenever the press would pause; the manual-tracking refusal comes before all of this (nothing is written).
  - Otherwise the task's `pausedUntil` is set to `stopPauseUntilMs(press, newEnd)` = the later of the press and the new end, **rounded up to 5 minutes** (the placement grid), **+ 30 minutes** (`STOP_PAUSE_MS`).
- **The answer** is the stopped block plus `taskPausedUntil`: the pause this Stop set (ISO), or null when it paused nothing. The web's toast follows it.

Examples (1-hour block Started at 09:00):

| Stop at | New end | Pause ends | Why |
|---|---|---|---|
| 09:15 | 09:15 | 09:45 | |
| 09:20 | 09:15 | 09:50 | Counted from the press. |
| 09:05 | 09:15 | 09:45 | The 15-minute floor; counted from the end. |
| 09:37 (never Started, automatic) | 09:30 | 10:10 | |

**After the write:** the announcement is `data.changed [schedule, tasks]` as before, and the usual after-mutation replan runs.

### Planning (`core/src/assemble.ts`)

A task whose `pausedUntil` is still ahead has its allowed windows clipped to start there. The clip sits right after the "schedule after" (`notBefore`) clip, so the later of the two wins.
- Only that task is affected. Pinned and Started blocks are not window-bound, so the user's own blocks stay where they are.
- The pause applies to every new or moving piece of the task, including later parts planned inside the pause.
- **No timer is needed.** Stop's own replan already places the rest at or after the pause end. The boundary is a stored instant, so every replan during the pause clips the same way, and idle replans write nothing. Once now passes it, the clip changes nothing, because the windows start at now anyway.
- In the 15-minute-floor case the task is still held until the floor end (unchanged hold rule). The existing block-end wake-up then plans the rest, clipped.

### Ending the pause

- **Time passing:** nothing runs. The clip simply stops mattering.
- **Start on any block of the task** (`POST /schedule/:id/start`, both tracking modes) clears it in the same locked section. It writes the task only when a pause is still ahead; one already over is left as it is.
  - Start on a block that has already ended is refused before anything is read or written (400 "This block has already ended.", `ENDED_START_MESSAGE`, small leftovers 2026-12-06), so it leaves the pause as it is.
  - Pressing Start early on the waiting piece is the natural resume: Start before a block moves it to round15(now).
  - "Start next" on *another* task leaves the paused one paused.
- **Resume:** `PATCH /tasks/:id { "pausedUntil": null }`, followed by the usual task replan. PATCH accepts only `null`: a pause is set by Stop alone, so a date answers 400.
- **Leaving the plan** (decision D): a status change to completed, backlog or archived clears `pausedUntil` in the same write (`services/tasks.ts` `updateTask`, the one path for the route and the MCP `update_task` / `complete_task` tools). Reopening the task plans it straight away.

### A part placed by hand inside the pause (decision C)

A block the user drags onto the planner inside the pause (POST /schedule: a pinned row) stays there. Pinned blocks are not window-bound, so the clip never moves it. It runs and counts like any block of the task: by itself in automatic tracking, once Started in manual tracking (and Start on it ends the pause).

### Not changed

- **Time tracking.** Spent is still the sum of finished blocks. A pause creates and deletes no rows.
- **The hold rule, the block-end wake-up and "not here" markers.** Both a marker and a pause cut the task's windows, independently.
- **Habits.**
- **"Start next" writes no pause.** The Started block of the new task occupies the time, so the old task's rest goes after it as before.

## 4. Data

- `Task.pausedUntil timestamptz NULL`.
- Migration `20261206000000_task_paused_until`, additive: one `ALTER TABLE "Task" ADD COLUMN "pausedUntil" TIMESTAMPTZ`.
- Old code ignores the column.
- An expired value stays in the row, harmlessly, until the next Stop, Start or Resume overwrites or clears it.

## 5. Where it shows

### Web

- **Stop** from the top bar, the mobile bar, the Next-up card or the block detail card (`useStopAndPause`):
  - Only when the server's answer says this Stop paused the task (`taskPausedUntil`), a toast reads **"‹task title› paused until 9:45 AM"** (the end the server set, in `settings.timezone`; the task's own title, not a tile's "Task: Subtask" label), with a **Resume now** button, for 8 seconds. It stays while its button is hovered or focused, then runs out the time it had left.
  - A Stop that paused nothing (A′, B, or a task off the plan) shows no toast.
  - A failed Resume says "Couldn't resume the task. Try Resume on its card."
  - A refused Stop shows the server's plain message through the usual planner-write feedback, and no "paused" toast. The schedule and tasks are refetched (the Stop mutation refreshes both on failure), so a block that was not running any more leaves the Stop control.
- **Planner task panel card** and **task drawer:** a line "Paused until 9:45 AM" (or "Paused until Tomorrow 12:20 AM") in `settings.timezone`, with a **Resume** button, while the pause lasts and the task is pending or scheduled. Both lines leave by themselves at the pause end: the planner re-renders then (as it does at block boundaries), and so does the drawer.
- **Resume** (`useResumeTaskMutation`, from the card, the drawer or the toast) takes the pause off the cached task at once, so the line goes; a failure puts it back. The card's and drawer's buttons are disabled while it is sent.
- **Next-up card and top bar:** no rule change. They show what is running or next. During the pause that may be another task, or the stopped task's leftover at the pause end ("Next · X · 9:45").

### MCP

- `list_tasks`, `get_task` and the board tool's task view gain `pausedUntil`: a time in the user's zone while the pause lasts, else null. `list_tasks`' description mentions it.
- There are no Start or Stop tools, so MCP never sets a pause and has no Resume.

## 6. What the user sees (default task buffer 0)

- **Automatic tracking:** X (1 h) Started at 09:00, Stop at 09:15.
  - X's block ends at 09:15. The rest of X (45 minutes) appears at **09:45–10:30**, instead of at 09:15, where it counted at once.
  - The freed 09:15–09:45 is re-flowed like any free time:
    - A task ranked above X would have taken it before too.
    - One ranked below X moves in only if it is 30 minutes long or less, or "Fill short gaps" is on. A small minimum piece alone does not do it: the engine places a longer task in its full-size pieces (a test pins this).
    - Otherwise the half hour stays empty.
  - At 09:45 X's piece begins and, as any planned piece in automatic tracking, counts by itself unless the user stops it again.
- **Manual tracking:** the same placement. The rest sits at 09:45, then slides with the clock once that time has come, until Started, as un-started pieces always do there.
- **A dated task:** X due at 10:00. The pause leaves only 09:45–10:00, shorter than X's 30-minute minimum piece. X is reported unscheduled (amber banner, ⚠ on its card); Resume puts it back.

## 7. Known limits

1. **In automatic tracking the original complaint is delayed, not removed.** When the pause ends, the leftover starts counting by itself unless the user acts.
2. **The freed half hour is usually empty.** X takes the first slot after the pause; only a lower-ranked piece that fits the gap moves in. This is intended (only the stopped task waits), but it can look like a break.
3. **Deadlines.** A pause can make a dated task late, which raises the warning (owner decision Q4). Resume fixes it.
4. **Google unreachable.** While planning is deferred, a mirrored piece of the paused task that lies inside the pause stays where Google shows it, because held rows are not moved. The first healthy reconcile moves it. New rows respect the pause.
5. **The pause can end well past 30 minutes after the press:** up to about 52.5 minutes. Start snaps to the nearest quarter, so a Started block may begin up to 7.5 minutes ahead; an immediate Stop then keeps the 15-minute floor (its end up to 22.5 minutes ahead), and the pause counts 30 minutes from that end, rounded up to 5. The toast, the card and the drawer all show the exact end.
6. **A Stop refused as not running (400).** Stop is offered on a block the browser thinks is running, and the server decides with its own clock. Three ways this shows up:
   - the browser's clock is behind: it still thinks a block runs a moment after it has ended on the server;
   - the browser's clock is ahead: just before an automatic piece begins on the server, the browser already shows it as running (automatic tracking);
   - a tab woken from sleep after the block's end still shows the old "Now".

   In each case the web shows the server's plain message and refetches the schedule and tasks, so the stale Stop goes away.
7. **Stale values.** An expired `pausedUntil` stays stored. It is ignored by planning, the web and MCP.
8. **"Start next" right after Stop.** If Start on another task deletes the just-stopped block (begun under 7.5 minutes before), the stopped task stays paused. Its rest still waits for the pause end, or for Start or Resume on it.
9. **A user without a settings row: two defaults.** The Stop check treats the mode as manual (the web's `trackingModeOf`, and the Start route), while the time-left rule follows the task view (`withSpent`, automatic). Each mirrors the code it must agree with; a user without settings has no planned blocks in practice.
10. **Stop reads every block of the user** (past and ahead) under the lock, to count spent time and the parts placed by hand ahead. GET /tasks' spent time reads the whole history the same way. A per-task read would need a new repository method (db, the server's repository interface and every fake); left for a separate change.
11. **Complete and Stop at the same moment.** PATCH /tasks writes the status outside the user lock, so a Stop whose locked section read the task just before a Complete landed can still write a pause onto the now-completed task. Mostly harmless: planning skips the task and the web shows no pause for it. But if the task is reopened before that pause runs out, it waits until then (Resume ends it), and MCP's task view shows the pause until it runs out.

## 8. Tests

- **core** `test/pause-after-stop.test.ts`:
  - `stopPauseUntilMs`, `isStoppable` in both modes, and `stopPauseFor`: the 5-minute boundary (09:54:59 pauses, 09:55 does not) and a 15-minute piece Stopped at 09:02 in both modes; B with the floor case, a 15-minute task, each mode's spent rule, and parts placed by hand ahead (all, some, or only auto-planned ones); a task off the plan;
  - a 15-minute-piece timeline in both modes: the next piece moves to 09:45 or later;
  - a hand-placed part inside the pause stays and counts (C, both modes); a lower-ranked task longer than the gap stays out even with a small minimum piece;
  - the assemble clip: only the paused task; an expired pause gives byte-identical input; the later of "schedule after" and the pause wins;
  - timelines in both tracking modes, buffers 0 and 10: Stop at 09:15, at 09:05 (end ahead) and at 09:20;
  - idle replans during the pause and at its end write nothing;
  - the plan once Start or Resume has cleared the pause (the clearing itself is the server's write, tested there); a 2-hour task's later part waits too; "Fill short gaps";
  - Stop on a never-Started piece;
  - a lower-ranked task that fits takes the freed time, and one that does not fit leaves it empty;
  - a dated task made late is reported unscheduled.
- **google** `reconcile-tracking.test.ts`: through `reconcile`, Stop at 09:15 inserts the rest once at 09:45. Polls before, at and (automatic) after the pause end write nothing more, in both modes.
- **server** `test/pause-after-stop.test.ts`:
  - Stop sets the pause (both modes, the floor and press cases, a never-Started piece) and the replan places the rest after it;
  - only the stopped task is paused;
  - the answer's `taskPausedUntil`; the 5-minute boundary and the 15-minute piece (replan puts the next piece at 09:45 or later) in both modes; B in both modes (B clears an earlier pause; B follows each mode's spent rule; the rest already pinned ahead); a task completed, backlogged or archived is not paused; the manual refusal comes first; a late Stop keeps an earlier pause;
  - not-running blocks (ahead, ended, ending now, and in manual tracking a begun never-Started one) are refused with nothing written, announced or re-planned;
  - completed, backlog and archived clear the pause (route and MCP tools); a PATCH that keeps the task in the plan does not; reopening plans straight away;
  - a Started block snapped ahead can be stopped;
  - Start clears the pause (both modes); Start on another task does not; Start on an ended block of the paused task is refused and keeps the pause; Start with no pause, or one already over, writes no task;
  - Resume; PATCH cannot set a pause;
  - the hand-over that deletes a just-stopped block keeps the pause.

  Updated: the old "Stop on an ended block keeps its end" test is now the refusal, plus a running-block cap test; `data-changed` uses a running block for Stop and lists the refusal.
- **server MCP:** `get_task` shows a pause while it lasts and null after.
- **db:** `pausedUntil` round-trips and clears.
- **web:**
  - `pause.test.ts`: the labels and the toast text in the settings zone; no pause off the plan; the next pause end;
  - the panel card's line, Resume, and its disabled state while sent;
  - the planner: the card's line leaves by itself at the pause end (checked to fail without the re-render); Resume takes it off at once;
  - the drawer's line and Resume;
  - `useResumeTaskMutation`: optimistic, rolled back on failure; the Stop answer's extra field kept out of the schedule cache; a refused Stop refetches;
  - the Next-up card: the toast only when the server paused, with the end; none when it paused nothing; a refused Stop shows the plain message and refetches;
  - the toast holds while its button is hovered or focused.
