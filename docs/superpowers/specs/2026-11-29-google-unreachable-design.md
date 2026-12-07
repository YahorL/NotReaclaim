# Planning While Google Is Unreachable — Design (as built)

**Status:** implemented on `feat/google-unreachable` (on `d5a5d63`). Step 1 of the design proposed on 2026-11-28; step 2 (pending Google writes) is not built.
**Scope:** `packages/core`, `packages/google`, `packages/server`, `packages/web`, and one repository query in `packages/db`. No schema change, no migration, no new dependency, no scheduler change.

## Owner decisions (2026-11-28)

| Question | Decision |
|---|---|
| While Google Calendar cannot be reached, what happens to blocks already in Google? | **They stay put; new work is planned around them; everything reshuffles when Google is back.** |
| Should the app say so? Re-plan while Google is unreachable? | **A quiet note at the top** ("Google Calendar can't be reached — changes will sync when it's back") while it lasts; **Re-plan works** (200 with a flag) and says the same. |
| Work done while Google was unreachable | **Only a piece still running when Google returns is sent, once.** Finished pieces stay app-only. |
| Things deleted while Google is unreachable | **May stay in Google for now**: a later step with a schema change (pending writes), not built. |

## Why the existing local plan could not be used

`planLocally` moves and sweeps rows in the database alone. For a Google-connected user that is wrong. Proven in the design simulation and pinned by `core/test/plan-and-apply.test.ts` "without the hold the same plan would have moved A and B":

1. A row moved offline still has its event at the old time.
2. At recovery, drift's rule for un-pinned rows is "Google always wins". It pins the row back at its old time and drops its key, and the urgent work loses its slot.
3. A row swept offline leaves its event orphaned (nothing walks "an event with no row").

## The rules

### 1. "Google unusable" (`google/src/errors.ts`)

- **`GoogleNetworkError`** (`errors.ts:55`): a request that never reached Google.
  - The client wraps `fetch`'s rejection when its signal did not abort (`google-client.ts:129`).
  - A bare `TypeError` (a bug in our own code) is never classified as one.
  - It extends `GoogleApiError` (status 503 by convention), so the reconcile code that treats a `GoogleApiError` as a row-level answer must exclude it explicitly (`isRowScopedGoogleError`).
- **`isGoogleNoAnswer`** (`:99`): a timeout, or a network failure. No answer at all.
- **`isGoogleUnusable`** (`:111`) covers all of:
  - no answer at all;
  - any `GoogleAuthError`, which includes a failed token refresh and a revoked grant;
  - 401, 429, any 5xx, and a 403 usage limit.

  It never covers another 4xx, an expired sync token, a missing Google account, or any unknown error.
- **The 502 message** for a network error is "Google Calendar could not be reached" (`server/src/errors.ts`).

### 2. Holding (`core/src/hold.ts`)

Holding a row means the plan treats it exactly like a pinned block, without moving it:

- busy time, and coverage for its task;
- a habit occurrence on it consumes its day;
- apply never matches, moves, sweeps, re-keys or recreates it.

How it is built:

- **Read side:** `holdingRepos` wraps the scheduling repositories, so a held row is read as `pinned: true` and carries a private mark.
- **`assemble.ts` — the only change there:**
  - one import line, `import { isHeldRow } from './hold.js';`;
  - one changed condition, `assemble.ts:222`, in the Started-key reservation loop: `(b.startedAt == null && !isHeldRow(b))`.

  So a held row's `task:<id>:<i>` index is reserved like a Started row's, and the task's other pieces never reissue it.
- **Apply side:** `ApplyScheduleOptions.hold` (`apply.ts:419`) puts held rows with the pinned ones. A held row's key is never released: a planned block that reissues it is not created this pass (`heldKeys`, `apply.ts:338` → `createDeferred`). That is the structural guard against writing to a held row.
- **`isHeldMirrored`** (`hold.ts:36`) picks what a plan made without Google keeps in place. A row qualifies when it:
  - has a Google event id;
  - is not pinned;
  - was never Started;
  - has not ended;
  - for a task, is not frozen; for a habit occurrence, has not begun.

  It includes un-pinned key-less rows Google shows (an unpin zombie is not swept with no Google delete).

### 3. Deferred mode (`core/src/plan-and-apply.ts`)

- **`planAndApply({ deferred: true })`:** one pass. Compute holds every `isHeldMirrored` row. Apply then runs with `deferExternal`: the circuit is open from the start (`apply.ts:267`), so no external call is made. A never-called mirror stands in when there is none.
- **Rows not yet sent** are created, moved and removed in the database. Their Google writes are counted as skipped (`attachFailed`, `pinnedFailed`), and a later cycle sends them.
- **`planDeferred`** (`:166`) is the same thing inside the per-user lock, for the server's back-off path.

### 4. No answer in the middle of an apply (`apply.ts:284`)

`ApplyScheduleOptions.isUnreachable` (reconcile passes `isGoogleNoAnswer`):

- The first such error opens the circuit, is reported once as `circuit-open`, and is isolated like a skipped row. Before, it aborted the apply.
- Without the option, it still aborts: unknown errors stay fatal.
- 401 and auth errors in the middle of an apply still abort.

### 4b. Mirrored moves in dependency order (`apply.ts`, Review A, 2026-11-29)

- **The sweep runs first.** A stale row only vacates a range. One whose removal fails or is skipped holds its range.
- **Mirrored moves go in dependency order.** A mirrored row is moved only into a range no other mirrored row still occupies in Google: the row vacating a range goes before the row entering it.
- **A blocked move is not sent.** A move whose target overlaps a range still held (a move or removal refused, skipped or unanswered this pass, or a move deferred here) is deferred (`updateDeferred`). It holds its own range, and so on transitively.
- **Why:** one refused or unanswered move could otherwise leave two blocks Google shows on the same time — and once both begin, the same time counted twice. The reviewer's case: A's move accepted onto B's range, B's move unanswered, Google gone for the outage.
- **Healthy case:** only the order of the writes changes. There are no extra writes, and the steady state is still zero writes.
- **Cycles** (two rows swapping places, a ring) cannot be ordered.
  - While the pass has met no failure, a cycle is sent in plan order.
  - After a failure, it is deferred whole.
  - Residual: a failure in the middle of a cycle (e.g. the second half of a swap refused) overlaps the two rows until the next cycle re-plans them (tested and documented).
- **Unified with the interim `held` list:** deferred moves join it, so neither creates nor never-mirrored moves land on them.

### 5. Re-planning around stuck blocks (`planAndApply`, online)

This replaces the "proper fix next" of the B2c interim rule. The online path runs:

1. **Pass 1** applies the plan as before, holding any row remembered as refused (rule 7).
2. **Pass 2, only when needed.** If Google refused (an answer) some mirrored rows' moves or removals, and as a result:
   - a row now overlaps one of them (`overlapsRefused`, `:50`), or
   - the interim rule held a block back (`createDeferred` / `updateDeferred` > 0),

   then the plan is computed again, holding every refused row, and applied again *with* Google. This moves the blocks that landed on a stuck row off it.
3. A refusal that left only an unused slot triggers no re-plan, so there are no extra Google writes for a one-off 5xx.
4. **Caps:**
   - at most `MAX_ONLINE_PASSES` = 3 online passes, then a last DB-only pass holding every row Google shows;
   - as soon as the circuit opened (a transient streak, or no answer), one last DB-only pass holding every row Google shows, and the result is flagged `googleDeferred`.
5. **The interim rule of B2c is KEPT as the fast path inside each pass:**
   - no new block, and no never-mirrored move, onto a range a refused row holds;
   - this saves the Google writes of creating a block there only for the next pass to move it.
6. **Counts:** a later pass adds its writes. Failure counts come from the online passes only; a DB-only pass adds only database refusals.

### 6. Reconcile (`google/src/reconcile.ts`)

- **Broken grant** (`googleAuthBrokenAt` set, `:177`): deferred at once. No token refresh is attempted until the user reconnects. `onUnusable(null)` is called.
- **`prepare`** (`:190`): token, calendar check, drift (including the lost-calendar recovery). A failure that `isGoogleUnusable` claims (`:183`) leads to deferred, with `onUnusable(cause)`. Anything else is thrown as before (settings missing, an unconfirmed listing 404, a 403 refusal, a bug).
- **`applyOnline`** (`:226`): `planAndApply` with the mirror, `isUnreachable: isGoogleNoAnswer`, and `holdFirst` from `stuckRows`.
- **Result:** counts, plus `googleDeferred: true` when Google could not be used for part of the replan.
- **Catch-up needs no stored state.** Held rows still match their events, so the first healthy drift sees only what the user changed in Google:
  - a moved event pins its row at Google's time;
  - a deleted event removes its row, and the engine re-places the block (R10).

  The normal diff then sends the rest, and row-derived ids make a lost insert adopted, not doubled.

### 7. No churn around a block Google refuses for good (`stuckRows`)

- **What is remembered:** a row refused with a definite answer (not 5xx, 429 or a usage limit), per user, in memory (`server.ts` passes one map), until `STUCK_HOLD_MS` = 30 min.
- **Effect:** pass 1 of later replans holds it from the start. Without this, every cycle would move its neighbours onto its range and back (the 5-minute churn class).
- **After expiry:** it is tried again. At most one move-and-back per 30 minutes while the refusal lasts.

### 8. Gap 3: a never-sent piece that began offline (`apply.ts:626`)

- An automatic-tracking frozen task piece with no event that is **still running** is attached once, online, under its row-derived id.
- After that it is never written again: frozen rows are never pushed, and drift stops listing it once it ends.
- Finished pieces stay app-only.
- This also re-sends a running frozen piece after a lost-calendar recovery (C11's test was changed on purpose).

### 9. Server

- **`google-reachability.ts`:** per-user `{ since, until }` in memory, `GOOGLE_BACKOFF_MS` = 2 min.
  - `markUnusable` starts or extends the back-off.
  - `markUsable` clears it and declares Google reachable again (a transition). Only a replan that actually used Google calls it.
  - `allowRetry` (Review B, 2026-11-29) only lifts the back-off, silently: the poll's working sync calls it so the following replan tries Google, without declaring Google reachable. Before the fix, a working primary-calendar sync with the NotReclaim calendar still failing flipped the state twice per poll (5 polls → 9 transitions).
  - `forget` drops the state silently: a broken connection (revoked grant) is no outage. The wiring also forgets on every `google.status { broken }` event — the grant broke, or a re-link healed it (re-review, 2026-11-29). A broken user is no longer polled, so without this a stale "unreachable since" would show the quiet note right after the re-link, and the next replan would log a misleading "answers again". Reconcile flags such a result `googleBroken` (with `googleDeferred`) and never calls `onUnusable` for it, so `unreachableSince` stays null and no "changes will sync" line is logged; the red banner covers it.
  - The wiring (log lines, the `google.status` event, the poll's sync hooks, reconcile's `onUnusable`) is `createReachabilityWiring`, tested in `server/test/reachability-wiring.test.ts`.
  - `onChange` fires on transitions only.
- **Router** (`replan-router.ts`):
  - a backed-off connected user is planned with `planDeferred` without touching Google;
  - otherwise reconcile runs, and its result marks the user unusable (`googleDeferred`) or usable;
  - a deferred result does not emit the "replan skipped blocks" warn for the Google writes it skipped because of the outage (failures that are `isGoogleUnusable`, and the circuit). Real refusals met before the replan turned deferred (a 403 about one event, a database refusal) are still warned, listing those failures and the counts of their kinds only (Review B, 2026-11-29).
- **Poll** (`replan.ts`):
  - a failed inbound sync no longer stops the replan: `onSyncFailed`, default logged;
  - `schedule.updated` is still emitted; `sync.completed` is emitted only when the sync worked.
  - The sync is the probe: it ignores the back-off; one that works calls `allowRetry` (the replan right after tries Google; only that replan, if it used Google, declares it reachable); one that fails as unusable calls `markUnusable`; a revoked grant does nothing (the token service flagged it); any other failure is logged.
- **Poller:** `listConnectedIds` leaves out broken grants (`googleAuthBrokenAt: null`, `user-repository.ts:46`). They are polled again after the user reconnects.
- **Logs:** one warn when a user's Google becomes unusable ("Google Calendar cannot be used: planning without it; changes will sync when it answers again", with the cause described) and one info when it answers again. While the state lasts nothing more is logged per cycle. The state changes only when Google's usability really changes: if Google itself alternates from one poll to the next (works, fails, works…) each real change is one transition — at most one per poll; a hysteresis was not added because it would delay the note's removal after a real recovery and hide a real relapse.
- **Status:**
  - `GET /auth/google/status` gains `unreachableSince` (ISO or null), distinct from `brokenAt`;
  - the `google.status` WebSocket event gains a variant `{ unreachable: boolean }`, emitted on transitions;
  - the web already refetches the status on any `google.status`.
- **`POST /schedule/replan`:** a replan made in deferred mode answers **200** with `googleDeferred: true` (it no longer throws). A 502 remains only for a replan that fails with a Google error that is not "unusable".
- **MCP:** write tools replan through `afterMutation`, which never rejects. During an outage the replan resolves deferred, so a tool answers `replanned: true` with the app's placement (`server/test/mcp/outage.test.ts`). `mapDomainError` is not involved: nothing throws. Built 2026-12-05 (`2026-12-05-small-leftovers-design.md`): every tool that changes the schedule (create/update/complete/delete task, move_task_on_board when it moves, pin_task, move_block, unpin_block) adds a plain `googleNote` while the user's planning is deferred, read after its replan from the same reachability state as the quiet note (`unreachableSince`), so `afterMutation` did not change. A broken grant (`googleAuthBrokenAt`) gives "Google Calendar needs reconnecting in NotReclaim: …" instead, over the unreachable note (owner decision 2026-12-06).

### 10. Web

- **`GoogleUnreachableNote`** (`app/shell`): a calm `role="status"` line under the top bars.
  - Text: "Google Calendar can't be reached — changes will sync when it's back".
  - Shown while `connected && brokenAt == null && unreachableSince != null`. The red broken banner keeps priority.
  - It clears itself on the next `google.status`.
- **Planner Re-plan:** on success with `googleDeferred` it shows the same line (`replan-google-deferred`) instead of anything resembling "Re-plan failed".

## Lock time and latency

| Situation | Lock time | Notes |
|---|---|---|
| A deferred replan | DB only | No Google call |
| Online apply with no answer | at most one 15 s timeout | The circuit then opens |
| First replan of an outage | — | The token refresh and/or first listing page wait up to ~30 s outside the lock; the user's replan queue waits |
| Later replans for 2 min | — | Edits and the block-end wake-up plan deferred at once |

**The poller:** an unreachable user costs one sync attempt per interval, and the replan right after it is deferred at once (the failed sync set the back-off).

## Tests (red → green, mutation-checked)

- **core `plan-and-apply.test.ts` (21 tests):**
  - deferred holding, and the counter-example;
  - the multi-cycle invariant: mirrored rows byte-identical across many deferred cycles (lengthen, shorten, urgent work, a habit, a start passing, both tracking modes), no overlap;
  - key reservation and the no-key-release guard;
  - `isHeldMirrored`;
  - no-answer opens the circuit;
  - the repair cases: accepted move onto refused, the never-mirrored deferred variant, failed stale delete, refuse-all bounded, `holdFirst`;
  - the gap-3 attach (running once, finished never, not while deferred);
  - shapes: habit preferred windows, category windows with buffers, beyond the horizon.
- **google `reconcile-unreachable.test.ts`:**
  - outage (timeout, network) → deferred cycles with edits on both sides: the app drags A; Google moves E and deletes F; B is completed; urgent C arrives;
  - → recovery: no duplicate, no orphan, drift pins only E;
  - → two steady cycles with zero writes;
  - refresh failure; broken grant (no token call); a piece begun offline sent once / a finished one not; `stuckRows`.
- **google `unusable-errors.test.ts`:** the error classes and predicates.
- **server:** `google-reachability.test.ts`, router back-off tests, poll tests, status route, `google-timeout.test.ts` (200 through the real router and reconcile), `mcp/outage.test.ts`.
- **db:** `listConnectedIds` leaves out broken grants.
- **web:** `GoogleUnreachableNote.test.tsx`, and the Planner Re-plan note.

## Existing assertions changed on purpose

| Test | Old → new |
|---|---|
| `google/test/reconcile.test.ts` "a request timeout still aborts the whole cycle" | Moved out of the aborts list into a new test: no further Google call, `googleDeferred`, the remaining rows stay where Google shows them. The bare-`TypeError` case stays in the aborts list, renamed "a bare TypeError (a bug, not a network failure the client saw)" |
| `google/test/reconcile-lost-calendar.test.ts` "a listing failing with a timeout / 5xx / 429 …" | rejected → resolves `googleDeferred`; still no confirming call and no new calendar. The 403 case still rejects (its own test) |
| same file, "a revoked grant fails before any listing" | rejects → resolves `googleDeferred`, no listing |
| same file, "creating the new calendar fails: the cycle fails …" | rejects → resolves `googleDeferred`; rows cleared and id forgotten as before; the next cycle recovers |
| same file, "… a running pinned Started block is re-sent, the others are not …" | The running frozen piece is now re-sent too (gap 3) |
| `google/test/reconcile-refused-overlap.test.ts` (both tests) | The new block was not created while A was refused (`created: 0`, `createDeferred: 1`) → it is planned around A at once (`created: 1`), still never over A, no churn (same rows each cycle). The second test now passes `stuckRows` as `server.ts` does, and asserts zero writes while A's refusal is remembered |
| `server/test/b2c-replan-after-started.test.ts` "known limit: … is never sent" | → "… is sent once while it still runs" (`attached: 1`, then nothing) |
| `server/test/replan.test.ts` "propagates a sync failure and emits nothing" | → the replan runs, `schedule.updated` is emitted, no `sync.completed`; the failure goes to `onSyncFailed` (or the log) |
| `server/test/google-timeout.test.ts` "fails an explicit replan with 502" | → 200 with `googleDeferred` through the real router and reconcile; the 502 path is kept for a replan that throws a Google error |
| `server/test/auth.test.ts` status shapes | Gain `unreachableSince: null` |

### Changed on purpose by the reviews (2026-11-29)

| Test | Old → new |
|---|---|
| `core/test/apply.test.ts` "a create that hits a foreign key…" | Writes `['update b-t1', 'delete b-t9', …]` → `['delete b-t9', 'update b-t1', …]` (sweep first) |
| `core/test/apply.test.ts` "one report per isolated failure…" | Reports ordered update, attach, delete → delete, update, attach |
| `core/test/apply.test.ts` "the probe: three rows always 503…" | Calls `['update b-f1', 'update b-f2', 'update b-f3']` → `['delete b-m1', 'update b-f1', 'update b-f2']`; counts unchanged |
| `core/test/apply-refused-overlap.test.ts` "order: moves, then the sweep…" | Renamed "order: the sweep, then moves…"; `['update A', 'delete S', …]` → `['delete S', 'update A', …]` |
| `core/test/apply-refused-overlap.test.ts` C8 replacement | `{ deleted: 1, createDeferred: 1 }` → `{ deleted: 0, updateDeferred: 1 }` (G waits behind refused A; replaced next cycle with `deleted: 1`) |
| `google/test/reconcile-unreachable.test.ts` broken connection | `unusable` `[null, null]` → `[]`; results gain `googleBroken: true` |
| `server/test/replan-router.test.ts` "a database refusal still warns" | The reconcile stub now reports the database failure: the warn keys on reported real failures |

## Interactions with Fill short gaps (rebased onto `a66c281`, 2026-11-29)

Each interaction is pinned by a test in `google/test/reconcile-unreachable.test.ts` ("with Fill short gaps on"). Those tests run a world with the outage against a control world with none, from the same inputs.

| | Interaction | Result |
|---|---|---|
| (a) | Keys | A held row reads as pinned and never Started. With the setting on, its key index is therefore skipped twice: by the merged pinned-key skip, and by the held reservation (`isHeldRow` in the Started loop). The engine's `skipChunkIndexes` is a set, so the duplicate is harmless. Off, the held reservation renumbers past it as before. Proven: no key collision; idle deferred cycles keep the same rows and keys (no growth); zero writes to held rows. Mutant "held keys neither reserved nor skipped" fails a test. |
| (b) | Manual tracking | Held un-started pieces at the sliding frontier stay where Google shows them while deferred (they would slide online). After recovery the plan equals the no-outage world's. |
| (c) | Habit buffer | A mirrored habit occurrence is held until it begins. It then gets `habit-running` ± the task buffer and, after it ends, `habit-tail` (the merged rule). Nothing overlaps; no mirrored task piece moves by a buffer offline; recovery converges with zero writes after. |
| (d) | Re-cuts at recovery | The recovery writes are the minimal set: one update per mirrored row that moved, one insert per row that got its event, one delete per mirrored row that went, plus the existing speculative derived-id delete for a removed row that never got its event. The dependency order adds no write; the steady state is zero. Swaps and rings between pieces are covered by the generic core tests (rule 4b). With key order = time order they were not produced by these scenarios. |
| (e) | Re-cut orphans | A re-cut during the outage that removes a piece whose insert landed: the derived event is removed on recovery (no orphan). |
| (f) | Convergence | Automatic and manual tracking both converge to the no-outage plan, and automatic ends with zero writes. |

## Known limits

- **Plan quality while deferred.** Blocks Google shows do not make room: an urgent task takes the next free slot and reshuffles at recovery. A completed task's held blocks stay until Google is back. With a broken grant this lasts until the user reconnects.
- ~~**Deletes made by routes while Google is unreachable leave their Google entries behind.**~~ **Closed by step 2, first cut (2026-11-30):** every such delete is now recorded as a durable pending Google delete after its row delete commits and drained once Google answers (`2026-11-30-pending-google-deletes-design.md`). Still open (second cut): app-event edits that never reached Google stay local (a later full resync can undo them, as before), and a failed first insert of an app event is not retried.
- **A write that timed out but landed** is pinned by the next drift at Google's time (unchanged).
- **Two mirrored rows overlapping.** Since the dependency order (rule 4b), a move is never sent onto a range another mirrored row still holds. One residual remains: a CYCLE of moves (a swap, a ring) sent while Google was healthy, whose later half fails.
  - If that half was refused (an answer), the same replan's re-plan pass moves the rows apart.
  - If it got no answer, the two rows overlap until the next HEALTHY cycle. That can be the whole outage, and if both blocks begin before then, their time is counted twice for good.
- **A row a transient 5xx keeps refusing** costs about three calls per cycle (its move in each online pass), is not remembered, and may move its neighbours and back once per cycle while it lasts.
- **A row Google refused for good** is held for `STUCK_HOLD_MS` (30 min). That also delays its retry once Google would accept it again (by up to 30 minutes).
- **Held rows beyond the horizon** are outside assemble's view: their key is not reserved, so a reissue is not created (`createDeferred`) and the plan is short one piece while deferred.
- **A mirrored past row** matched by a reissued key (manual tracking) is not moved while deferred: its piece is missing until recovery.
- **A Started, un-pinned, mirrored row** is not held; the apply's refusal path keeps it.
- **In memory only.** The back-off, `stuckRows` and the "unreachable since" state live in one process. A restart forgets them, which is harmless (the first replan re-learns). The unadopted-event memory that used to be here is now the durable pending-delete list (step 2, first cut, 2026-11-30): it survives a restart, keeps entries 30 days and at most 1,000 per user.
- **A lasting failure that is not an outage** (a persistent 401, an OAuth client Google rejects) is planned around like an outage. It is announced once, then a reminder "still cannot be used" with the error class/status at most once per hour while it lasts (`STILL_UNUSABLE_REPORT_MS`).
- **Network vs bug at the client boundary.** Only `TypeError("fetch failed")` — Node's fetch's network failure — becomes a `GoogleNetworkError`. A fetch-time programming error (an invalid header value, a URL it cannot parse) is rethrown as it is and stays fatal. A `TypeError` whose cause carries a network code (`UND_ERR_*`, `ECONNRESET`, `EPIPE`, `ETIMEDOUT`, `ENOTFOUND`, TLS codes, …) is a network failure too. So is any failure while the answer's body is read after its headers arrived: undici's `TypeError("terminated")`, the connection cut mid-answer, where a write may have landed (re-review, 2026-11-29). What cannot be told apart: a `fetch failed` caused by something local (e.g. a proxy misconfiguration) reads as "unreachable".
- **The first replan of an outage** waits up to ~30 s outside the lock.

### Rows removed during an outage whose insert may have landed (Review A, 2026-11-29)

- **The case:** a row with no stored event id may still have an event in Google — its insert under the derived id landed, the answer was lost. If a deferred, circuit-open or unanswered pass removes such a row, the event cannot be looked for. Before this batch the next healthy sweep removed it.
- **The fix:**
  - the apply reports such rows (`ApplyOutcome.unadoptedLeft`, `planAndApply` result, `planDeferred`'s callback);
  - reconcile remembers them per user — since 2026-11-30 as speculative entries of the durable pending-delete list (`ReconcileDeps.pendingDeletes`; this replaced the in-memory `unadoptedEvents` / `rememberUnadoptedEvents`);
  - on the next healthy cycle reconcile deletes `eventIdFor('block', rowId)`, best effort (404/410 = done), stopping when Google is unusable again.
- **The flush is gentle** (re-review, 2026-11-29):
  - at most 25 deletes per healthy cycle (now `PENDING_DELETE_DRAIN_PER_CYCLE`), fewest failed attempts first, then oldest, the rest next cycle (nearly all answer 404);
  - an entry Google refuses with a definite 4xx that is not a usage limit is dropped at once (with one log line) instead of being retried for the whole retention (now 30 days);
  - a usage limit or another sign Google is unusable stops the flush and keeps the entries.
- **Rows that had a stored event id:** since step 2's first cut (2026-11-30) these are recorded too, by every route that removes one.
- **Server deletes too:** server-side removals of such rows (DELETE /schedule, unpin, Start/complete short pieces, task/habit delete) record the derived id through `unadopted-events.ts` and try once; what is left waits for the drain — no warn line any more.

## Step 2 (not built)

- ~~**Pending Google writes**~~: the DELETES are built (first cut, 2026-11-30, `2026-11-30-pending-google-deletes-design.md`). App-event edits are the second cut, waiting for the real-Google probe.
- **First-insert retry for app events.** Owner decision 2026-11-30: retry for 24 h, checking first (second cut, not built).
- **Pieces that finished during the outage** (sending them was declined for now).
- **Pinned blocks that ended during the outage.** Google keeps their planned end.
