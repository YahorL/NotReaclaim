# "Not here": × on a future tile — design

**Status:** built on `feat/not-here` (base `fb9b416`). This is part 2 of the Started-tiles design (`2026-11-30-started-tiles-design.md` §5).

## Owner decision (2026-11-30)

× on a planned **future** tile or habit occurrence means **"not here"**. The app remembers the slot, plans that time somewhere else (a habit skips that day), and offers Undo. Past blocks ("Remove from record") and running blocks (no ×) stay as built in part 1.

## Representation: a small table, not a column

The design note proposed one nullable column on `ScheduledBlock` that would keep the deleted row as an invisible marker. Checked against `fb9b416`, that column would have to be skipped or respected by every reader of block rows:

- **Planning:** assemble (busy time, coverage, spent, the hold rule, the weekly habit count, the edge day); apply (its three phases, the sweep, key handling, dependency-ordered moves, `held`); the pinned pass; drift; deferred planning (`hold.ts`).
- **Google:** pending deletes.
- **Server and web:** the manual sweep, `GET /schedule`, stats, MCP `get_calendar`, the unscheduled banner.

A missed reader would show a marker as a tile, count it as time, or sweep or re-key it.

**Chosen: a separate table `NotHereSlot`**:
- `id`;
- `userId` → `User`;
- `taskId` → `Task` or `habitId` → `Habit` (exactly one set; both cascade on delete);
- `startsAt`, `endsAt` (the removed tile's range);
- `createdAt`.

Only assemble reads it, through one optional repository on `SchedulingRepositories` (absent means no markers). Only the DELETE route and Undo write it. Every existing reader of block rows stays untouched. The owner was told "one new database field"; this small table is the equivalent with the smaller blast radius. The migration is additive: `20261201000000_not_here_slots`.

## Semantics

**What is remembered.** The removed tile's time range, for its task or habit only.

**Task.** The task's pieces may not overlap the remembered range. Its windows have the range cut out in assemble, before the notBefore and edge-day clipping, so the dated edge fallback sees the cut too.
- Other tasks and habits may use that time. A marker is not busy time.
- If the cut makes a dated task impossible to place, it shows as unscheduled like any other shortage.
- With "Fill short gaps" on, the same cut windows are used.

**Habit.** "Skips that day": the eligible day containing the occurrence is taken out of that habit's allowed and preferred windows.
- The week may place the occurrence on another eligible day with room.
- If there is none, the week's target shrinks with its capacity, so no "missed" warning is raised for a day the user skipped.
- The skipped occurrence does not count as happened.

**Hand-placed (pinned) future task block.** Same as an auto tile: it is removed and its slot remembered. Its time then goes elsewhere.

**Started blocks.** A future Started block is "running" and cannot be deleted (part 1). Markers still apply to a held task: they restrict where its later time may go.

**× on a piece of a held task** (a Started piece of the task is running; review 2026-11-30).
- A held task plans no more than its pieces already planned ahead. Without a fix, the removed hour waited for the Started piece to end and the toast was wrong.
- **Rule:** a marker stays in the held budget while it is still ahead (`endsAt > now`) and no row of the task was created **or changed** at or after it. The replan that re-places the time writes that row — a new piece, or an existing piece moved or grown to take the hour — so from then on the row carries the time and the marker no longer counts. (Until 2026-12-05 only a created row retired it: with "Fill short gaps" the hour could be merged into the next piece, no row was created, and the marker counted the hour a second time on every later replan, planning time the hold withholds. `2026-12-05-small-leftovers-design.md`.)
- **Why this is correct:**
  - Right after ×: budget = rows + removed piece = the budget before.
  - Once replaced: rows alone.
  - Two quick × count both.
  - × on the replacement counts the newer marker — and, see the residual below, the older one again.
  - If no room is found, the marker keeps counting, so the hour stays reported unscheduled.
  - It is bounded by `remaining`, so time freed by a late Start still waits for the block to end (tested).
- **Residual:** a replacement placed only in part (one of two pieces fits) stops the marker counting, so the unplaced part waits for the hold to end.
- **Known limit (accepted by the owner, 2026-12-06):** any later write to one of the task's rows retires the marker, not only the write that re-placed the hour (a Google id stored, a drift pull). If the removed hour had found no room, it then waits until the running Started block ends, and its unscheduled warning disappears until then. At the block's end the hold is over: the hour is planned again, or warned about again (tested).
- **Residual (known limit, 2026-12-05):** × on the replacement of a removed piece — a new piece, or an existing piece that grew to take the hour — brings the first marker back into the budget: that row was what retired it, and once it is removed nothing shows the first hour was re-placed. The held task can then plan up to its whole remaining time while held (for example the minutes a late Start freed). Bounded by `remaining`, tested. Closing it needs the removed row's `createdAt` stored on the marker (a schema change), left to the owner.

**Keys.** The marker keeps the removed piece's engine key (`NotHereSlot.engineKey`). That index stays reserved (`skipChunkIndexes`), so the task's other pieces are never renumbered into it. Before this, an untouched later piece was deleted and re-created in the same slot: one Google delete and one insert of an identical event. Tested in core and through `reconcile`: one insert for the moved hour, no write to the untouched piece.

**How long a marker lives.**
- A task marker has no effect once its range is past; a habit marker, once its day is past (`expandHabit` emits no windows for past days).
- Markers that ended more than a day ago are deleted whenever a new marker is created for the user.
- There are at most 200 live markers per user; the oldest are dropped first.

**Repeated ×.** × on the replacement tile adds another marker. The task then avoids both ranges.

**Undo.** Removes the marker and re-plans at once. The toast promises only "put back in the plan". The engine is deterministic, so with nothing else changed the time usually returns to the same slot, but that is not guaranteed.

## Routes

**`DELETE /schedule/:id`** on a task or habit block that starts after now (never Started):
- The row and its Google event are removed as today (`removeBlockAndEvent`, pending deletes as built).
- A `NotHereSlot` is recorded after the row delete, in the same locked section. The marker takes the removed block's id, so the client undoes it by the id it already knows.
- The usual after-mutation replan runs at once (before, a future delete did not replan).
- The answer stays **204**. A first draft answered 200 with the marker id; giving the marker the block's id kept the route's contract and every existing test of its mechanics.
- Unchanged: past blocks (remove from record), habit occurrences that have begun (204, nothing remembered), and app events. Running Started blocks are still refused.
- **If saving the marker fails** (the row is already gone): one warn line, and the delete still answers 204, announced and re-planned. Losing the marker only means the time may come back to that slot at the next replan (review 2026-11-30).

**`DELETE /schedule/not-here/:id`** (Undo; `id` = the removed block's id): removes the marker under the user lock, announces `data.changed [schedule]` and re-plans. 204; 404 for an unknown or another user's marker. The path is under `/schedule`, so it is already proxied by Vite and Caddy.

Planning reads the markers everywhere it plans: `planLocally`, Google `reconcile` and deferred planning (`holdingRepos` spreads the repositories), and `/schedule/preview` (the route passes `deps.repos`).

**MCP:** no tool. No delete-block tool exists, and none is added.

## Web

- × on a future task or habit tile: no confirmation. The tile is removed optimistically; once the delete succeeds, the toast says **"Moved elsewhere"** with an **Undo** button (shown for 8 s; toasts gained an optional action button).
- The detail card's action for a future block is **"Not here"**.
- The tile's × is labelled "Not here — plan this elsewhere".
- *(Updated 2026-12-19, owner decision.)* A touch screen shows no × on any tile: a tap opens the detail card (a bottom sheet below md), and its "Not here" / "Remove from record" / "Delete" does what the × did. A fine pointer keeps the hover ×.
- **Tile action matrix:**
  - running: Stop, no ×;
  - past task block: "Remove from record", with confirmation;
  - past habit block: deleted at once;
  - future task or habit block: "Not here" + Undo;
  - app event: Delete (unchanged).

## Zero-churn and safety

- An idle replan after a "not here" writes nothing: the cut windows are the same on every replan.
- With no markers, assemble's output is byte-identical to `fb9b416`. Proven over 2000 generated inputs (random tasks, habits, blocks; both tracking modes; "Fill short gaps" on and off; three time zones): 0 differences between a build of main's core and this core, with the repository absent and with an empty marker list. The same harness with one real marker reports 1462 differences, so it does detect a change.
- Tested end to end: through `planLocally` (× then Undo), through `reconcile` (an idle poll after a marker writes nothing), and in core.

**A failed Undo** (404: no marker was saved or it was dropped; 500; no answer) shows a warning toast, "Couldn't put it back in the plan." (review 2026-11-30).

**Database.** CHECK `not_here_slot_one_source` (exactly one of taskId / habitId) is raw SQL in the migration, like `scheduled_block_one_source`. Apart from it, `prisma migrate diff` matches the migration.

## Known limits

- ~~**Two × presses in quick succession give only one Undo**~~ (the second toast replaces the first). Closed by `2026-12-02-skipped-slots-design.md`: every skipped slot still ahead can be undone from the planner's "Skipped (n)" list.
- **A replacement placed only in part** stops the held budget from counting the rest (see "× on a piece of a held task").

- **Undo is offered only in the 8-second toast.** After that a marker can be undone only by waiting for it to expire, or by deleting and re-creating the task or habit. A "show skipped slots" view would be a follow-up.
- **A toast with a button disappears on its own.** Keyboard users must reach it within 8 s (it is the last thing announced).
- **The client clock decides which × a tile shows** (past vs future). Near the boundary the server decides from its own clock; the outcome is still correct, only the toast differs.
- **No MCP tool** exposes "not here".
