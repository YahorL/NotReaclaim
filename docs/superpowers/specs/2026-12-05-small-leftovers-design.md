# Small leftovers from the review ledgers — design (as built)

**Status:** built on `fix/small-leftovers` (base `2860302`), one commit per item.
**Scope:** `packages/server`, `packages/google`, `packages/core`, `packages/db` (one additive migration). No web change, no scheduler change.

Five follow-ups from earlier review ledgers. Each was checked in the code first and reproduced with a failing test before the fix.

## 1. MCP tools say when Google Calendar lags (`googleNote`)

**Was it real?** Yes. While Google cannot be used, a replan is made without it and Google gets the changes later (`2026-11-29-google-unreachable-design.md`). The web shows a quiet note and `POST /schedule/replan` answers `googleDeferred: true`. The MCP write tools said nothing, so an assistant could not explain why the user's Google Calendar was behind.

**What changed.** Every tool that changes the schedule now adds one field while planning is deferred:

> `googleNote`: "Google Calendar can't be reached right now: this change is saved in NotReclaim and will reach Google Calendar when it's back."

- Tools: `create_task`, `update_task`, `complete_task`, `delete_task`, `move_task_on_board` (only when it moves), `pin_task`, `move_block`, `unpin_block`. Subtask and read tools never carry it. When Google is fine the answers are exactly as before (no field).
- **How it is decided:** after the tool has waited for its replan, from the same state the web's quiet note shows (`google-reachability.ts` `unreachableSince`, served by `GET /auth/google/status`). That replan is what marks Google unusable or usable again, so `afterMutation` did not need to hand its result back.
- **A broken grant** (`googleAuthBrokenAt` set; owner decision 2026-12-06) gives a different note, and it takes precedence over the unreachable one:

  > `googleNote`: "Google Calendar needs reconnecting in NotReclaim: this change is saved here but won't reach Google Calendar until then."

  A broken grant never sets the reachability state, so without it an assistant calling over MCP would have been told nothing, while the app shows its red banner.
- Each of these tools' descriptions says in one clause that `googleNote`, when present, says why Google Calendar is behind.
- Tests: `server/test/mcp/outage.test.ts` (through the real router and reconcile, and per tool, for both notes).

## 2. Per-entry back-off for pending Google deletes

**Was it real?** Yes. An entry Google kept failing on (a 5xx about that one event) was retried on every healthy cycle for 30 days, about 8,600 calls.

**Could it be done without a column?** No. The table has `attempts` and `createdAt` only, no `updatedAt`. A back-off computed from `createdAt` and the attempt count gives no back-off to an old entry with few attempts, which is exactly the state right after an outage. So it needs the time of the last try.

**What changed (cap and stamping settled by the owner, 2026-12-06).**
- New nullable column `PendingGoogleDelete.lastAttemptAt`. Migration `20261205000000_pending_google_delete_backoff` is additive. It was tested fresh, and as an upgrade over a database that already held an entry with `attempts = 3`: that entry keeps its count, gets `NULL`, and is tried at the next drain.
- **The rule:** an entry that failed `n` times is not tried again until `min(2^n × 5 min, 1 h)` after its last failed try. That is 10, 20 and 40 minutes, then every hour. It is `PENDING_DELETE_BACKOFF_MS` in `google/src/pending-deletes.ts`. The pending-deletes spec had named a 6-hour cap; the owner chose 1 hour (2026-12-06).
- An entry with no `lastAttemptAt` is always due: never failed, or failed before the column existed.
- **The filter runs in the query, before the 25-per-cycle limit,** so entries still waiting never take the places of due ones.
- The two entries a Google-wide stop lands on are backed off too. Each healthy cycle that hits such a stop raises their `attempts`, so after hours of Google failing on deletes while the rest of the cycle works, they can wait up to an hour after Google is fine again. Kept as built (owner decision 2026-12-06).
- An entry stuck for the whole 30 days now costs about 720 calls instead of about 8,600. The other rules are unchanged: fewest attempts first, two failures in a row stop the drain, 30 days, 1,000 per user.
- **Rejected:** a `nextAttemptAt` column. It would put the policy into the data, and the ledger named `lastAttemptAt`. Also rejected: a back-off derived from the poll interval, which the google package does not know.
- Tests:
  - db (real Postgres): the filter at each level and its boundary, the stamp, and filter-before-limit;
  - google: a stuck entry polled every 5 minutes is tried at 08:10, 08:20, 08:40, 09:20 and 10:20, while a new entry still drains at once;
  - one existing test now expects 2 attempts instead of 3, because the back-off skipped a cycle.

## 3. "Not here" and a held task's budget

**Was it real?** Yes: a real leak, not only a theoretical one.

- A held task (a Started piece is running) plans no more than its pieces planned ahead. A marker left by × adds its hour back until a row of the task is created at or after it.
- But the replan can re-place that hour by growing an existing piece instead of creating one. With "Fill short gaps" on, the hour merged into the next piece.
- No row was created, so the marker kept counting. Every later replan then planned the hour a second time.
- That let a late Start's freed minutes through while held, which is the surprise tile the hold exists to prevent. Reproduced: 165 → 180 planned minutes while the Started block still ran.

**What changed.** A marker now stops counting once a row of the task is created **or changed** at or after it: `max(createdAt, updatedAt)` in `assemble.ts` `notHereBudgetMs`.

- **Known limit, accepted by the owner (2026-12-06):** any later write to one of the task's rows retires the marker, not only the write that re-placed the hour (a Google id stored, a drift pull). If the removed hour had found no room, it then waits until the running Started block ends, and its unscheduled warning disappears until then. At the block's end both come back. A test pins this: never above the task's remaining time, and the warning returns once the block has ended.
- The `endsAt > now` filter was untested. It is now pinned at its boundary: a marker ending exactly now does not count, and one ending 1 ms later does.

**Not fixed: needs a schema change (owner decision).** × on the *replacement* of a removed piece brings the first marker back, whether the replacement is a new piece or an existing piece that grew to take the hour (both tested). That row was what retired the marker, and once it is removed nothing shows the first hour was re-placed. The held task can then plan up to its whole remaining time while held. No rule without a column separates this from "two quick ×", where both markers must count. Closing it needs the removed row's `createdAt` stored on the marker. It is bounded by the task's remaining time; a test documents it and the not-here spec lists it as a known limit.

## 4. A running legacy un-pinned Started row sent to Google twice

**Was it real?** Yes, reproduced with the store-mode `FakeGoogleClient` and snapshot reads (rows as off the wire). In automatic tracking such a row is both a running frozen row and a pinned row (`isPinnedRow`). Apply's "send a running frozen row once" pass inserted its event, then the pinned pass inserted it again in the same apply, because it held the row as read before the first insert. The second insert was answered 409 and adopted with a PUT: one insert, one 409 and one PUT, where one insert was enough.

**What changed.** The frozen-row pass skips Started rows: the pinned pass owns them (`core/src/apply.ts`). Now one insert, no PUT, and the next cycle writes nothing (`google/test/reconcile-idempotent-insert.test.ts`).

## 5. `POST /schedule/:id/start` on a block that has already ended

**Was it real?** Yes. It is reachable only through the API: the web offers Start only on blocks still to come, and there is no MCP Start tool. The started-tiles spec already said such a Start "keeps its times and ends nothing else", but the hand-over still ran from the ended block's past start:

- automatic tracking: running auto pieces were ended at round15(now), and a Started block begun before it was cut at its start;
- manual tracking: such a Started block was cut too.

**What changed (owner decision 2026-12-06).** Start on a block with `endsAt <= now` on the arrival clock is refused: 400 `bad_request`, "This block has already ended.", and nothing is written, announced or re-planned (`schedule-routes.ts`, `ENDED_START_MESSAGE`). The route's comparable refusals (deleting a running Started block, unpinning a Started block) answer 400, so this does too. This replaces the first fix of this branch, which kept the ended block's times and only skipped the hand-over. The started-tiles spec and the tests that pinned the old 200 were changed with it.

No web path sends it: the web Starts only `nextBlock` or `startNext`, both of which begin after now on the client's clock (`web/src/app/shell/currentOrNext.ts`).

## Known limits

- **The first MCP write of an outage where Google hangs carries no `googleNote`.** The tool waits at most 8 s for its replan (`DEFAULT_REPLAN_WAIT_MS`), and a Calendar call that hangs times out only after 15 s, so the answer comes back before the replan has marked Google unreachable: `replanned: false` is the signal then. Writes after that replan has settled carry the note.

## Commits

One per item (1–5) on `fix/small-leftovers`, then this note. The review follow-ups (2026-12-06) added: the broken-grant note, the 1-hour cap, the 400 for an ended block, the accepted not-here limit, and small test-fake fixes.
