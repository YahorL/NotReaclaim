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

## 2. The problem it fixes

Before this change, Stop ended the block and the replan put the rest of the task straight back:
- In automatic tracking with the default task buffer of 0, the rest landed **at the moment of the Stop**, began at once, counted as tracked time, and the top bar showed "Now · X" again.
- In manual tracking the rest sat at the now-line, sliding forward until it was Started.

## 3. The rule

### Stop (`POST /schedule/:id/stop`)

**Only a running block can be stopped.**
- "Running" is core `isStoppable`: a task block that has begun and not ended, or a Started block that has not ended. A Started block may begin up to 7.5 minutes ahead, because Start snaps to the nearest quarter.
- This is the union of the web's two "running" rules (`currentOrNext.ts` `isRunningBlock`, manual and automatic). So the web never offers Stop on a block the server refuses: the planner shows Stop only for a running block, and so do the top bar and the Next-up card.
- A block still to come, or one that has already ended (including one ending exactly now), gets **400** "This block is not running, so there is nothing to stop."
  - Nothing is written, announced or re-planned.
  - Before, such a Stop answered 200: it pinned an ended block, and it cut a future block to start + 15 minutes. Only the API could reach that.
- Unchanged: 404 for an unknown block, 400 for a non-task block.

**The write.** Under the user lock, with the arrival clock:
- The block ends at `stopBlockEndMs`, as before: round15(now), never before start + 15 minutes, never after its end. It is pinned.
- Its task's `pausedUntil` is set to `stopPauseUntilMs(press, newEnd)` = the later of the press and the new end, **rounded up to 5 minutes** (the placement grid), **+ 30 minutes** (`STOP_PAUSE_MS`).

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
- **Start on any block of the task** (`POST /schedule/:id/start`, both tracking modes) clears it in the same locked section. It writes the task only when it was paused.
  - Pressing Start early on the waiting piece is the natural resume: Start before a block moves it to round15(now).
  - "Start next" on *another* task leaves the paused one paused.
- **Resume:** `PATCH /tasks/:id { "pausedUntil": null }`, followed by the usual task replan. PATCH accepts only `null`: a pause is set by Stop alone, so a date answers 400.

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
  - Once the server has answered, a toast reads **"‹title› paused for 30 min"**, with a **Resume now** button, for 8 seconds.
  - The toast gives no time. The exact end (which can be up to 45 minutes after the press, in the 15-minute-floor case) is on the card and in the drawer.
  - A failed Resume says "Couldn't resume the task. Try Resume on its card."
  - A refused Stop shows the server's message through the usual planner-write feedback, and no "paused" toast.
- **Planner task panel card** and **task drawer:** a line "Paused until 9:45 AM" (or "Paused until Tomorrow 12:20 AM") in `settings.timezone`, with a **Resume** button, while the pause lasts. The drawer's line leaves by itself at the pause end.
- **Next-up card and top bar:** no rule change. They show what is running or next. During the pause that may be another task, or the stopped task's leftover at the pause end ("Next · X · 9:45").

### MCP

- `list_tasks`, `get_task` and the board tool's task view gain `pausedUntil`: a time in the user's zone while the pause lasts, else null. `list_tasks`' description mentions it.
- There are no Start or Stop tools, so MCP never sets a pause and has no Resume.

## 6. What the user sees (default task buffer 0)

- **Automatic tracking:** X (1 h) Started at 09:00, Stop at 09:15.
  - X's block ends at 09:15. The rest of X (45 minutes) appears at **09:45–10:30**, instead of at 09:15, where it counted at once.
  - The freed 09:15–09:45 is re-flowed like any free time:
    - A task ranked above X would have taken it before too.
    - One ranked below X moves in only if a piece of it fits in 30 minutes: a short task, a small minimum piece, or "Fill short gaps".
    - Otherwise the half hour stays empty.
  - At 09:45 X's piece begins and, as any planned piece in automatic tracking, counts by itself unless the user stops it again.
- **Manual tracking:** the same placement. The rest sits at 09:45, then slides with the clock once that time has come, until Started, as un-started pieces always do there.
- **A dated task:** X due at 10:00. The pause leaves only 09:45–10:00, shorter than X's 30-minute minimum piece. X is reported unscheduled (amber banner, ⚠ on its card); Resume puts it back.

## 7. Known limits

1. **In automatic tracking the original complaint is delayed, not removed.** When the pause ends, the leftover starts counting by itself unless the user acts.
2. **The freed half hour is usually empty.** X takes the first slot after the pause; only a lower-ranked piece that fits the gap moves in. This is intended (only the stopped task waits), but it can look like a break.
3. **Deadlines.** A pause can make a dated task late, which raises the warning (owner decision Q4). Resume fixes it.
4. **Google unreachable.** While planning is deferred, a mirrored piece of the paused task that lies inside the pause stays where Google shows it, because held rows are not moved. The first healthy reconcile moves it. New rows respect the pause.
5. **The toast says "30 min",** while the real end may be later: from the block's new end in the 15-minute-floor case, and rounded up to 5 minutes. The card and drawer show the exact time.
6. **Clock skew.** If the browser still thinks a block runs a moment after it has ended on the server, Stop answers 400 with the plain message.
7. **Stale values.** An expired `pausedUntil` stays stored. It is ignored by planning, the web and MCP.
8. **"Start next" right after Stop.** If Start on another task deletes the just-stopped block (begun under 7.5 minutes before), the stopped task stays paused. Its rest still waits for the pause end, or for Start or Resume on it.

## 8. Tests

- **core** `test/pause-after-stop.test.ts`:
  - `stopPauseUntilMs` and `isStoppable`;
  - the assemble clip: only the paused task; an expired pause gives byte-identical input; the later of "schedule after" and the pause wins;
  - timelines in both tracking modes, buffers 0 and 10: Stop at 09:15, at 09:05 (end ahead) and at 09:20;
  - idle replans during the pause and at its end write nothing;
  - Start clears the pause; Resume; a 2-hour task's later part waits too; "Fill short gaps";
  - Stop on a never-Started piece;
  - a lower-ranked task that fits takes the freed time, and one that does not fit leaves it empty;
  - a dated task made late is reported unscheduled.
- **google** `reconcile-tracking.test.ts`: through `reconcile`, Stop at 09:15 inserts the rest once at 09:45. Polls before, at and (automatic) after the pause end write nothing more, in both modes.
- **server** `test/pause-after-stop.test.ts`:
  - Stop sets the pause (both modes, the floor and press cases, a never-Started piece) and the replan places the rest after it;
  - only the stopped task is paused;
  - not-running blocks (ahead, ended, ending now) are refused with nothing written, announced or re-planned;
  - a Started block snapped ahead can be stopped;
  - Start clears the pause (both modes); Start on another task does not; Start with no pause writes no task;
  - Resume; PATCH cannot set a pause;
  - the hand-over that deletes a just-stopped block keeps the pause.

  Updated: the old "Stop on an ended block keeps its end" test is now the refusal, plus a running-block cap test; `data-changed` uses a running block for Stop and lists the refusal.
- **server MCP:** `get_task` shows a pause while it lasts and null after.
- **db:** `pausedUntil` round-trips and clears.
- **web:**
  - `pause.test.ts`: the labels in the settings zone;
  - the panel card's line and Resume;
  - the drawer's line and Resume;
  - the Next-up card's Stop toast and Resume now; a refused Stop gives no "paused" toast.
