# Started tiles: Unpin, Delete, Start — part 1 as built

- **Status:** part 1 is implemented on `fix/started-tiles`, based on `1650929`.
- **Part 2** ("not here" for future tiles and habit occurrences) is the next batch; it is outlined in §5.
- **Design and options:** `~/.claude/projects/-home-nyx-ai-Projects-NotReclaim/notes/design-started-tiles.md`.

## 1. Owner decisions (2026-11-30)

1. **Unpin is not offered on a Started block.**
   - A Started block is always treated as pinned in planning and apply.
   - The API refuses unpinning one (400), and so does MCP.
   - Rows already un-pinned and Started are protected without a data migration.
2. **A block that is running right now has no ×, only Stop.** Stop keeps the time worked. The delete route refuses a running Started block.
3. **× on a past task block (Started or not) means "Remove from record".** The web asks for confirmation first. The record is removed and that time is planned again at once.
   - Future tiles and habit occurrences keep today's behaviour until part 2.
4. **Start and "Start next":**
   - Automatic tracking: Start on a piece that is already running keeps its start and minutes.
   - Manual tracking: Start ends a running Started block at the hand-over, so there is no 15-minute overlap.
   - "Start next" skips the running task's own next part.
   - The `unpin_block` MCP text says to use the app's Stop.

## 2. Rules as built

### Core
- `spent.ts` `isPinnedRow(b) = b.pinned || b.startedAt != null`. It is used in:
  - `assemble.ts`: `pinnedBlocks`, i.e. busy time and coverage while the block runs or lies ahead;
  - `assemble.ts`: beyond-horizon Started coverage;
  - `apply.ts`: the first loop's pinned branch, so the row is never matched, moved, swept or replaced, and its echo is skipped.
- Started keys are never issued by assemble, so the pinned branch never releases one in practice. A plan that names one anyway gets the pinned holder's treatment: the key is released and the block created anew; the Started row's times are untouched.
- The pinned pass (`mirrorPinnedBlocks`) uses `isPinnedRow` too (review A): a legacy un-pinned Started row that never got a Google event gets it once, in one insert: apply's send of a running frozen row skips Started rows, which the pinned pass owns (until 2026-12-05 a running one was sent by both in the same apply; the second insert was answered 409 and adopted). A steady state writes nothing to Google; this is tested in core and through `reconcile`, poll after poll, in both modes.
- **Drift** (`google/src/detect-drift.ts` `googleWins`) arbitrates an un-pinned Started row like a pinned one: the newer copy wins, instead of Google always winning. This keeps it consistent with the pinned pass, which may push such a row.
- Deferred planning (`hold.ts` `isHeldMirrored`) still excludes Started rows: they keep their own (now pinned) rules.
- The trailing task buffer is unchanged: an ended un-pinned Started row is already frozen in automatic tracking.

### Server
- **PATCH `{pinned:false}` on a Started row** (`services/blocks.ts` `updateBlock`, under the lock) answers 400 with `STARTED_UNPIN_MESSAGE`. Nothing is written or announced and there is no replan. A drag (times + `pinned: true`) is still allowed.
- **DELETE `/schedule/:id`** (`schedule-routes.ts`):
  - A Started row with `endsAt > now` is refused with 400 `RUNNING_DELETE_MESSAGE`. This covers a running block and one still ahead (the web's "running" rule).
  - The decision uses the row read under the lock, never the unlocked peek.
  - Any **past task block** (`endsAt <= now`) is removed together with its Google event and any unadopted derived event, announced, and **re-planned at once**.
  - **The clock is read under the lock** (review B), so a block that ended while the request waited behind a replan is judged past, not running.
  - **A past habit block:** deleted with no replan, and the web shows no dialog.
    - Main's weekly-count rule (since `a326402`) is that an occurrence that happened counts toward its week and a deleted past one no longer does.
    - So the next replan (the delete triggers none) may plan another occurrence that week, on any eligible day from now on, what is left of today included.
    - Tested in core (with and without the past row) and through the server (204, no replan, then `planLocally` plans one).
  - A future block is deleted with no replan, as before.
- **Start:**
  - Automatic tracking:
    - A block that has begun keeps its times (`startBlockPatch(..., keepBegun)`: stamp and pin only).
    - The **other running blocks end at the hand-over moment** (review A): the exact minute of the press, or the current second when one began within that minute. They do not end at the piece's old start, where a block begun after it used to be kept whole and both kept counting.
    - Still applies: blocks begun under 7.5 minutes ago are removed (auto pieces, or Started ones), and a hand-placed block begun within the press's very second is left whole.
    - **The overlap stays counted on both.** Example: Y 09:00–10:00 running, H 09:30–10:30 over it, Start on Y at 09:40. H ends at 09:40; 09:30–09:40 counts on both (70 tracked for 60 of wall time). That is the user's own overlap (two blocks ran at once); the alternative, rewriting Y's start or H's record, would drop time that was counting.
    - A Started block still running is left exactly as it is (`{pinned: true}`; `startedAt` kept); other running blocks are not touched.
    - Start on a block that has already ENDED (`endsAt <= now` on the arrival clock) is **refused**: 400 `bad_request`, "This block has already ended." (`ENDED_START_MESSAGE`, the same 400 convention as the route's other refusals), and nothing is written, announced or re-planned (owner decision 2026-12-06). No web path sends it: the top bar, the mobile bar and the Next-up card Start only `nextBlock` or `startNext`, both of which begin after now on the client's clock (`web/src/app/shell/currentOrNext.ts`), and there is no MCP Start tool — so only a direct API call reaches it. Until 2026-12-05 such a Start ran the hand-over from the block's past start and cut blocks still running; the 2026-12-05 fix kept its times instead, which this refusal replaces.
  - Manual tracking: a running **Started** block ends at the hand-over through `endRunningPieces`, with the same rules as automatic tracking: begun under 7.5 minutes ago it is removed. Un-started blocks are never touched.
- **MCP `unpin_block`:** the text says "a started block cannot be unpinned: it is tracked work and stays where it is — to end it, use Stop in the app." It already refused Started blocks.

### Web
- `WeekGrid`: no Unpin on a Started tile, and no × on a running tile (`runningKeys`).
- `BlockDetailCard`: Stop for a running block; Unpin only for a pinned block that was never Started; Delete is labelled "Remove from record" for a past task block (`detail.past`).
- `Planner`: × or Delete on a past task block opens `ConfirmDialog` ("Remove from record?"); confirming deletes the block, using the existing optimistic delete with rollback. A future block, or any habit block, is deleted at once.
- **Focus:** Cancel returns focus to the control that opened the dialog. After the removal (the opener goes with the block) focus lands on the planner grid pane (`tabIndex -1`), never `<body>`.
- `currentOrNext`: `startNext` skips blocks of the running task.

### Interaction with main's habit and edge rules (rebased onto `a326402`)
- **Habit rows never have `startedAt`.** Only Start sets it, and Start answers 400 for a non-task block. So `isPinnedRow` on a habit row is its `pinned` flag, and the habit rules that read the raw flag (the weekly count's "pinned and still ahead", the edge day's `hasRowOnEdge`) stay exact.
- **Undated-last ordering and the dated edge fallback** changed no assertion in the Start or hand-over tests.
- **Start keeping a running piece's start** creates no new placement. The piece is pinned, so "Fill short gaps" and the horizon-end guard never see it. Tested: with "Fill short gaps" on, the replan after such a Start writes nothing.

## 3. Before deploy: count the protected rows (read-only)

Run on the production host from `/opt/notreclaim`. Credentials come from the `db` container's own environment, and the session is read-only:

```sh
cd /opt/notreclaim && docker compose exec -T db sh -c 'PGOPTIONS="-c default_transaction_read_only=on" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
SELECT count(*) FROM "ScheduledBlock" WHERE "startedAt" IS NOT NULL AND pinned = false AND "endsAt" > now();
SQL
```

The count is the number of un-pinned Started blocks still running or ahead. The next replan used to sweep them; after this change they stay as they are.

## 4. Known limits

- ~~**Buffer 0 in automatic tracking** (replan-after-Started spec, unchanged): a Stop that ends the block at `now` puts the rest straight back.~~ Fixed 2026-12-05 (`2026-12-05-pause-after-stop-design.md`).
- **The wake-up timer is lost on a restart.** Boot re-arms Started blocks still running or ahead.
- **A Started block dragged into the future** is "running" by the web's rule. It cannot be deleted until it has ended; Stop on it gives start + 15 minutes.
- **A running never-Started piece (automatic tracking):** the API still deletes it; only the web hides its ×.
- **The manual-tracking hand-over has no web control.** The web offers no Start while a Started block runs in manual tracking, so the rule is reachable through the API only.
- **Clock skew near a block's end.** If the browser thinks a block has ended a moment before the server does, × is offered and the server answers 400. The toast then shows the server's message ("This block is running… Use Stop…").
- **The hand-over overlap** (§2, review A): time two blocks ran at once before a Start stays counted on both.
- ~~**Pause after an explicit Stop:** not built. It needs a stop marker.~~ Built 2026-12-05 (`2026-12-05-pause-after-stop-design.md`): a `Task.pausedUntil` column, not a block marker.
- **The legacy un-pinned flag stays on old rows.** It is harmless, since planning ignores it for Started rows.

## 5. Part 2: "not here" — built 2026-12-01, see `2026-12-01-not-here-design.md`

(As built it uses a small `NotHereSlot` table instead of keeping the block row as a marker; the outline below is the original idea.)

- **Future planned tiles:** × removes the tile and its Google event, and the app remembers the slot. The block is kept as an invisible marker until its end, using one new nullable column.
- **Effect:** the task's time is planned elsewhere, never back in that slot. A habit occurrence skips that day (the day counts as used). An Undo toast clears the marker.
- **Code touched:** assemble (exclude the marker range from that item's windows; consume a habit's day); apply (markers are never matched or swept, and are purged after their end); every reader skips markers (GET /schedule, stats, drift, the manual sweep).
