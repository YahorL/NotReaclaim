# Google Calendar and Sync Fixes (B2c) — Design

**Status:** implemented on `fix/b2c-google-sync`: phase 1 (C1–C5) and phase 2 (C6–C11).
**Scope:** `packages/db` (repository methods only), `packages/core`, `packages/google`, `packages/server`. No scheduler, schema, migration or web change.
**Source:** the scoping pass of 2026-11-27 against `b93ae23` (every claim re-checked against the code before implementing).

## Owner decisions (2026-11-27)

| Question | Decision |
|---|---|
| Deleting a task or habit: what happens to its entries in Google Calendar? | **"Remove upcoming, keep past"**: upcoming and in-progress entries go, past ones stay as a record of the time spent. |
| Entries already left behind by deletes made before the fix | Left alone (deleted by hand). No sweep for "an event with no row": on the NotReclaim calendar it cannot tell leftovers from events the user typed there. |
| Unpinning a block that has already begun, or was Started | It **stays** where it is (its tracked time is safe). Only blocks that have not begun are removed and re-planned (extends F14 "unpin removes it + replans"). |
| When Google is failing, should newly planned blocks still appear in the app at once? | **"App first"**: yes; they reach Google when it recovers (C7). |
| An app-created event edited in the app and in Google within minutes | **"The app's edit wins"** (C10). |
| A deleted NotReclaim calendar stops every cycle for that user | **"Fix the lost calendar in this batch"**: the app recovers by itself (C11). |
| Usage-limit 403s | Any 403 in domain `usageLimits` (or with one of its documented reasons) is transient (accepted 2026-11-27 with phase 1). |

## Phase 1 — implemented

### C1 (item 5): no warn line when a user without Google creates an app event

- **Problem.** The noise came from `bestEffortGoogleWrite` (`server/src/google-writeback.ts`) catching `GoogleNotConnectedError` on every `POST /calendar/events` by a user who never linked Google: one warn line with a stack per event. Not from the poller or the replan (the poller lists only users with a refresh token; an unconnected user's replan is `planLocally` and logs nothing).
- **Rule.** Only the first insert (`mirrorNewAppEvent`) passes `quietWhenNotConnected`: a missing account there logs at debug. An edit or delete of a row that **already carries Google ids** (`mirrorAppEventEdit`, `removeMirroredEvent`, `removeMirroredEventWithToken`) stays a warn: there a missing account leaves the Google copy stale or orphaned. Any other failure on insert (a broken grant, a Google error, storing the ids) still warns.
- Deviation from the scoping note: it proposed the quiet branch in `bestEffortGoogleWrite` for every caller, which would also have silenced the orphaning paths.

### C2 (item 6): warn once when the stored time zone is invalid

- **Problem.** `assembleScheduleInput` reports an invalid stored `settings.timezone` (planned as UTC) in `timezoneFallbackFrom`, but `computeDesiredSchedule` dropped it.
- **Rule.** `computeDesiredSchedule(…, hooks?: ComputeHooks)` calls `onTimezoneFallback(storedZone)` (best effort: a throwing hook is ignored, since this runs under the user lock). `planLocally` and `ReconcileDeps.onTimezoneFallback` forward it. The server wires **one** in-memory warn-once (`server/src/timezone-warning.ts`, keyed by user; a different invalid zone warns again) into both replan paths and `GET /schedule/preview` (`AppDeps.onTimezoneFallback`): at most one line per user per process start for an unchanged zone.
- Limit: the wiring in `server.ts` has no test of its own (the helper, the hook and each forwarder do).

### C3 (item 8 + 9b): 403 usage limits are transient; a 502 carries no Google body

- **Problem.** `GoogleApiError` kept Google's raw body in `message` and parsed nothing, so a 403 rate limit was isolated per row but never counted toward apply's three-strike circuit; and `mapDomainError` sent that raw body to the browser in the 502 reply, while the 502 itself was not logged.
- **Rule.**
  - `GoogleApiError` gains optional `reason` and `domain`, parsed from `error.errors[0]` of a JSON body (anything else: undefined). The constructor stays backward compatible (`GoogleTimeoutError` still calls `super(504, …)`).
  - `isTransientGoogleError` = 429, any 5xx, or a **403 usage limit**: domain `usageLimits` (any reason), or one of its documented reasons (`rateLimitExceeded`, `userRateLimitExceeded`, `quotaExceeded`) even without a domain. `quotaExceeded` is included deliberately: the circuit only stops further calls in that apply; the next cycle retries either way. `forbiddenForNonOrganizer`, unknown and unparsed 403s stay isolated and non-transient.
  - A 502 reply says `Google Calendar request failed (HTTP <status>)`, or `Google Calendar did not respond in time` for a timeout (Google sent no status). The error itself is logged at warn by the app's error handler.
- Web: the planner shows its own "Re-plan failed. Try again." for `POST /schedule/replan`; other save errors show the server's message (`saveErrorText`), which now reads as a sentence. No web change needed.

### C4 (item 4): the "unpin zombie"

- **Problem.** `PATCH /schedule/:id {pinned:false}` writes only `pinned`. A row with no `engineKey` (hand-placed by `POST /schedule`, pinned by drift, or a released key) then fitted neither of apply's sets: never moved, swept or mirrored, and not busy time for assemble. Its task was planned a second time next to it and its Google event stayed.
- **Rule.** In apply's classification, an unpinned, not frozen, key-less row that has **not begun** (`startsAt > now`), was **never Started** (`startedAt == null`) and belongs to a task or habit joins the existing stale sweep, whose rules are unchanged (skip ended rows and begun habits; Google first, then the row; isolated per row; the circuit applies). The replan the unpin already triggers removes it and the engine re-places the task. Rows already stuck are cleaned on their next replan.
- Left alone (each pinned by a test): a Started row unpinned later; an ended row; a begun habit; an automatic-tracking frozen row; manual-tracking history kept by `requireStartSince`; a manual-tracking row that has begun but was never Started (owner decision above — the scoping note's rule would have swept it); a row of no task or habit; a pinned key-less row.

### C5 (item 1): deleting a task or habit removes its Google entries

- **Problem.** `DELETE /tasks/:id` and `DELETE /habits/:id` deleted the owner; its rows cascaded and nothing ever found their events again (drift and apply only walk rows). The 30-day purge of completed tasks in `GET /tasks` had the same hole for pinned rows that survive completion.
- **Rule** (`server/src/owner-delete.ts`, `deleteWithMirroredEvents`):
  1. Under the per-user lock: read the owner's mirrored rows that end after now; delete the owner (the cascade); re-read and keep only events whose row is really gone.
  2. After the lock: look up the token, delete the events one by one. 404/410 = already gone. The first other failure, or a failed token lookup (even "not connected": these rows carry Google ids), stops the loop with **one** warn line giving the count left. The route still answers 204. No Google call runs under the lock (a habit can have many events, each with a 15 s timeout).
  3. Then what the routes did before: announce and replan.
- DB first, Google after (unlike `DELETE /schedule/:id`, which removes the event before the row under the lock): here the rows are gone before any Google call, so no replan can PUT to a deleted event. A crash between the two orphans events, as before.
- **Purge.** `GET /tasks` peeks unlocked at completed tasks older than the cutoff and takes the lock only when there is one, so a plain list never queues behind a replan. The cutoff is fixed per request, so the purge removes a subset of what the peek saw; the re-read (step 1) drops the events of a task un-completed in between.
- **A replan running at the same time** (tested against a real `reconcile`): compute + apply run under the same lock, so they either finished before the read (what they mirrored is included) or start after the delete (no owner, no rows). Drift runs outside the lock and only updates or deletes rows it already read; a write to a cascaded row fails that one cycle with NotFound, exactly as any cascade did before. Nothing re-creates a row or an event, and the next cycle is clean.
- Supersedes the "Task deleted mid-piece … Their Google events are orphaned (pre-existing)" row of `2026-11-25-automatic-tracking-freeze-design.md`, and moves task/habit deletes inside the lock (`2026-11-25-lost-edits-per-user-lock-design.md` listed task/habit cascades among the writers outside it).

## Phase 2 — implemented

### C6 (item 2a): event ids derived from the row; a repeated insert adopts the event

- **Problem.** An insert that succeeded while its id write failed (a reset connection, a lost reply, a crash in between) left the row unmirrored; the next cycle inserted again: a duplicate event.
- **Ids (`google/src/event-ids.ts`, `eventIdFor`).** `nrb` (blocks) / `nre` (app events) + the row uuid's hex digits (lowercase, no dashes; 35 characters); any other id is spelled as the hex of its UTF-8 bytes. Google's rule: base32hex (`a-v`, `0-9`), 5–1024 characters, unique per calendar. Never derived from an engine key: keys are reissued and handed between rows. No migration: ids already stored stay as they are.
- **`insertOrAdopt` (`google/src/insert-or-adopt.ts`).** Insert with the id. On 409 the calendar already holds it (our own earlier insert, or a deleted event if Google keeps deleted ids reserved): write the desired body plus `status: "confirmed"` to it — PUT for blocks, PATCH for app events — and return the id. If that write answers 404/410, insert WITHOUT an id (Google picks one): only after a 409 then a 404/410, so a row can never fail forever. Any other error is rethrown unchanged.
- **Where.** `insertEvent(…, { id })`; reconcile's mirror inserts every block through it, under its row's id (`ScheduleMirror.create(block, row)` now receives the row). A block's id is never stored on the row before its insert succeeded: drift deletes an in-window row whose stored event is missing.
- **Fake.** `FakeGoogleClient.eventStore` (opt-in): a Google-like store that honours ids, answers 409 on an existing id and 404 on writes to unknown ids, lists what it holds, and has switches for the two behaviours the docs leave open (below). Legacy tests keep the scripted `g-evt-N` fake.

### C7 (item 2b): app first — a new block's row is saved before its Google insert

- Owner decision "App first". The create branch saves the row with no event ids and attaches it through the path a row planned before Google was linked uses (`attachEvent`): while Google fails, new blocks appear at once and are sent by a later cycle. A new block that gets its event counts `created`; one whose insert fails counts `created` + `attachFailed` (was: not saved, `createFailed`). `createFailed` now means the database refused the row.
- "Insert landed, id write lost" and "crash between the insert and the id write" end with ONE event next cycle (adopted under the row's id) **while the row still exists**. If the row is removed before a cycle adopts that event (Review A, 2026-11-28) — by apply's stale sweep (task completed, key not reissued, unpin zombie), `DELETE /schedule/:id`, an unpin that removes it, the short-piece removal of Start next or of completing its task, or deleting its task or habit — the removal also deletes the row-derived event: in apply through the optional `ScheduleMirror.deleteUnmirrored` (an external call like any other — isolated, transient ones counted toward the circuit, skipped once it is open, a call with no answer aborts — but speculative, so its failure never keeps the row and is reported as an `orphan`); on the server through `unadopted-events.ts` after the user lock (best effort; no call for a user without Google or without a NotReclaim calendar; 404/410 = done). Only that row could ever have used the id, so no live row's event is touched. Bound: rows that end after now — the manual-mode sweep removes only ended rows and makes no such call, so a lost insert of a block later discarded un-started in manual tracking stays in Google's past (known limit). Cost: normally one call per removed row with no id, usually answered 404; rows without an id for a connected user are rare (created while Google refused, a frozen piece never sent, pinned rows beyond the horizon, rows planned before linking, rows a lost-calendar recovery cleared), and the sweep makes at most one call per swept row, as it already did for mirrored ones; past rows cleared by a lost-calendar recovery are never swept, so no bulk deletes hit the new calendar.
- **Limit (pinned by a characterisation test):** this covers Google *answering and refusing* a write (isolated per row) and the open circuit. An insert that gets **no answer** (a timeout, a network failure) is not row-scoped and still aborts the apply at that row, as every such error does: that one new row is saved, later new blocks are not, and the next cycle stops at the same row while Google stays unreachable. And reconcile still lists Google (drift) before it plans: if the token refresh or that listing fails, nothing is planned, as before. Widening the abort rule would touch the incident-hardened isolation rules (open question for the owner).
- The compensating delete for refused creates (`isRejectedCreate`, `unsavedRow`) is gone: a refused create now happens before any Google call (tests pin zero mirror calls for it).
- The lock spec's create order is updated (`2026-11-25-lost-edits-per-user-lock-design.md`, A4 and §6).
- The counts reach the `POST /schedule/replan` reply, `schedule.updated` and `makeReplan`'s warn line (which already includes `attachFailed`); the web only types them.

### C8 (item 7): an update answered "event gone" replaces the row

- Rows drift never lists (beyond a shortened horizon, or a past row moved forward by a reissued key in manual tracking) whose event the user deleted in Google failed `updateFailed` on every cycle, forever.
- Reconcile's mirror throws core's `MirrorEventGone` for a 404/410 on the PUT of an already-mirrored row (never from `insertOrAdopt`'s own adopt step). Apply then deletes the row (`deleted`) and creates the block anew in the same pass (`created`, a new row so a new id). The pinned pass keeps it a failed row: the next drift honours the user's Google-side delete. Any other answer stays an isolated `updateFailed`. Re-inserting a block the user deleted is the existing rule R10 (a deleted auto block may reappear).

### C9 (hazard 6.4): no duplicate row for an app-created event

- A sync landing between the insert and `setGoogleIds` created a read-only `google` row; the id write then hit the unique key and the app row stayed unlinked.
- `mirrorNewAppEvent`: token lookup, then the `nre…` id is stored on the app row, THEN `insertOrAdopt(…, 'patch')`. A sync that lists the new event matches the app row and keeps it `app` (Postgres test); no DB write follows a successful insert. After a failed insert: a definite refusal (a Google 4xx) clears the ids again (`clearGoogleIds`; edits stay local, as before); a timeout, 5xx or network failure keeps them, since the insert may have landed — a later PATCH/DELETE then targets the right event (a 404 there is only logged).
- Narrower than the scoping note (which cleared on any `GoogleApiError` but a timeout): a 5xx may have been applied, and clearing then would recreate the orphan-plus-mirror duplicate this item prevents.
- A user with no Google account gets no ids stored (the token lookup comes first; C1's quiet path stays).

### C10 (hazard 6.2): "The app's edit wins"

- A sync whose listing predated an app edit's PATCH could upsert the old values over the app row — permanently if the PATCH failed, or if only the title changed.
- `CalendarEventRepository.upsertMany(userId, events, { listedAt })`, one transaction: per id an `updateMany` that touches an APP row only when `updatedAt < listedAt` (mirrored rows always), then `createMany({ skipDuplicates })` for ids with no row; an id listed twice keeps its last copy (as the per-row upsert did). The sync passes its own `now`, read before the token refresh and the listing. Both stamps come from the host clock.
- After a successful `patchEvent` the PATCH route writes the same merged values once more (`mirrorAppEventEdit` now says whether it succeeded): `updatedAt` is then later than any listing that could predate the patch, and a stale upsert that landed in between is undone. Postgres test: an update with identical values still advances `updatedAt`.

### C11 (item 9c): the lost calendar — "Fix the lost calendar in this batch"

- **Problem.** If the user deletes the NotReclaim calendar in Google, `ensureAutoScheduledCalendar` keeps returning the stored id, drift's listing of it fails, and every cycle (mutation, poll, manual Re-plan → 502) fails: that user's schedule stops updating for good.
- **Detection (`reconcile.ts` `isCalendarGone`).** Only drift's listing failing with a 404 `GoogleApiError` or a `SyncTokenExpiredError` (the client reports every listing 410 that way) is a *candidate*: Google does not document what listing a deleted calendar answers. It is then **confirmed** by a second, cheap, independent call on the calendar resource itself (`GoogleClient.calendarExists`, Calendars: get): only a 404/410 there counts. A calendar the user merely hid from their list still answers 200 (hiding changes the calendar-list entry, not the calendar). A timeout, 5xx, 429 or 403 from either call never counts; a failing confirmation acts on nothing and the listing error is thrown. A revoked grant fails at the token refresh, before any listing (and sets the broken-connection flag as before). Event-level 404s (writes) never reach this path.
- **Recovery (`forgetLostCalendar`), under the per-user lock** and only while the lost id is still the stored one (a recovery that already ran is not repeated): clear the Google ids of every one of the user's rows on that calendar (new `ScheduledBlockRepository.clearGoogleIdsForCalendar`, one `updateMany`; no schema change), THEN forget the stored id. In that order: a failure in between leaves the lost id stored, so the next cycle recovers again; the reverse would leave rows pointing at a calendar drift no longer lists, and drift would delete them. One warn line per recovery (`ReconcileDeps.onCalendarLost`, wired in `server.ts`: user, lost calendar id, rows cleared).
- **Re-sending.** After the lock, the ensure path creates a new calendar and drift lists it (empty). Rows with no ids are skipped by drift and re-sent by apply in the **same cycle** through the existing attach paths: upcoming engine rows (attach of an unchanged/changed never-mirrored row) and pinned rows inside the horizon (pinned pass), each under its row-derived id (C6; ids are unique per calendar, so the new calendar takes them). Not re-sent: past rows (their ids are cleared; history is not re-sent), a running unpinned frozen piece (neither the diff nor the pinned pass writes it), rows beyond the horizon until they enter it.
- **No loops, no duplicates.** At most one recovery per reconcile call: if the new calendar's listing fails too, that error is thrown. If creating the new calendar fails, the cycle fails with the rows cleared and the id forgotten; the next cycle's ensure creates it (no second warn). Two recoveries never run at once because every replan for a user goes through one per-user queue (`serialisePerUser`, single process): that alone guarantees one new calendar. The stored-id check under the lock only protects the clearing (it is not repeated after another recovery); `ensure` itself runs outside the lock, as before. The next cycle lists the new calendar, finds every re-sent row, removes none.
- **A second trigger:** a calendar that still exists but is no longer accessible to the linked account (for example after the user re-linked a different Google account — nothing in the server resets the stored calendar id on re-link) also answers 404 to both calls, and is recovered the same way: a new calendar in the account now linked. The old account's events stay where they are.
- **Unaffected:** the inbound sync and the app-event mirror use the PRIMARY calendar only (`PRIMARY_CALENDAR_ID` in `sync.ts` and `google-writeback.ts`); the recovery touches `ScheduledBlock` rows on the lost calendar and the user's stored calendar id, never a `CalendarEvent` row.

## Interactions with the re-plan-after-Started rule (verified 2026-11-28, after the rebase onto `b007cf2`)

`2026-11-28-replan-after-started-design.md` landed underneath this branch (held tasks, Started rows keep their keys, the block-end wake-up). What was checked, and how:

- **One replan, every hook.** `server.ts` passes the time-zone warn-once (both replan paths and `GET /schedule/preview`) and `onCalendarLost` to the inner `reconcileBound` / `planLocallyBound`; `makeReplan` over them is wrapped once by `withBlockEndWake`, and that one `replan` goes to the routes, the poller and the wake-up itself. `armAtBoot` still runs after `listen`; shutdown still calls `wake.stop()`. Verified by reading (`server.ts` has no test of its own).
- **C4 × Started rows.** The zombie sweep takes only never-Started key-less rows: a key-less Started row, pinned or not, ahead or beyond the horizon, is kept (`apply.test.ts` "the unpin-zombie sweep never takes a Started row"; mutation: dropping the `startedAt` guard fails it). The un-pinned KEYED Started row stays the batch's documented limit (swept by the long-standing stale sweep), unchanged by C4.
- **C7 × "nothing at the press".** The batch's timelines (`core/test/replan-after-started.test.ts`) pass unchanged and mean the same: with app first a new piece is still one row create plus one mirror insert, so `created: 0` and `google.create: 0` at a Start press still prove nothing was planned. The wake-up's replan with Google refusing inserts saves the task's rest at once (`created` + `attachFailed`), arms nothing further (no Started block ends after it: no spin), and the next replan sends it (`server/test/b2c-replan-after-started.test.ts`).
- **C8 × recorded rows.** Only un-pinned, not frozen, keyed rows that the plan matches reach the "event gone → replace" path. Frozen and pinned rows never do, and a Started row's key is never in the plan (assemble numbers a task's pieces past every key a Started row holds). As defence in depth apply now never replaces a Started row: the "gone" answer is isolated (`updateFailed`) and the row kept (`apply.test.ts` "an 'event gone' answer never replaces a Started row"; red before the guard).
- **C11 × Started, frozen, past and beyond-horizon rows.** The recovery clears every row's ids and changes no time, `startedAt`, pin or key; a running pinned Started block is re-sent in the same cycle; the frozen running piece, the past one and the Started one beyond the horizon are not (the latter once it enters the horizon); the next cycle removes nothing (`reconcile-lost-calendar.test.ts`). The wake-up reads `startedAt`/`endsAt` only, which the recovery never touches.
- **C5 × a running Started block.** Deleting its task removes its in-progress event; the after-mutation replan re-arms from the rows and, with none left, cancels the wake-up — no stale fire (`b2c-replan-after-started.test.ts`).
- **`planLocally`'s 7th parameter / `ReconcileDeps`.** Every caller the batch added passes at most six arguments; the new `ReconcileDeps` fields are optional except `clearGoogleIdsForCalendar` on the block repository, which every caller's repository has (typecheck).
- **New known limit (C7 × automatic tracking).** A piece saved while Google refused it and that BEGINS before Google is back is frozen in automatic tracking and is never sent (neither the diff nor the pinned pass writes a frozen row; pinned by a test). Before C7 such a piece did not exist and the next cycle placed it anew. Follow-up candidate: attach frozen never-mirrored rows that are still running.

## Interactions with the MCP connector (verified 2026-11-28, after the rebase onto `b7fc1c2`)

The remote MCP connector (`2026-11-27-mcp-connector-design.md`) moved the task and block writes into a shared service layer (`server/src/services/`) that the HTTP routes and the MCP tools both call.

- **Task delete.** `delete_task` and `DELETE /tasks/:id` both call `services/tasks.ts` `deleteTask`, which now goes through `deleteWithMirroredEvents` (C5): the MCP tool removes the task's upcoming Google events too. Its test (`mcp/task-tools.test.ts` "delete_task") asserted the old orphaning ("deleteEvent never called", the connector's documented out-of-scope bug) and now asserts the removal. There is no MCP habit tool; `DELETE /habits/:id` and the `GET /tasks` purge keep using the helper directly.
- **App calendar events.** No MCP tool writes calendar events (`get_calendar` only reads), so C9/C10 apply to the HTTP routes only.
- **Blocks.** `pin_task`, `move_block` and `unpin_block` use the same `services/blocks.ts` as `/schedule` (lock choreography, Google removal). The connector's "unpin fix" (`block-removal.ts` `isOrphanOnUnpin`: a task block with no key, never Started, not begun is removed at the unpin, with its event) uses the same rule as C4; C4 still matters for habit rows and for rows unpinned before that fix (its decision D9 "pre-existing orphans aren't healed" no longer holds: the next replan sweeps them). `unpin_block`'s text stays true: "removed" is the route's removal, "unpinned" rows are keyed or begun, which C4 never sweeps. There are no MCP Start/Stop/delete-block tools.
- **Errors.** Tools map errors with the same `mapDomainError`, so a failed Google call answers `google_api_error: Google Calendar request failed (HTTP …)` and never Google's body; `defineTool` now also logs a 502 at warn, like the HTTP error handler (`mcp/endpoint.test.ts`).
- **Composition.** The MCP surface gets `{ app, deps, afterMutation }` from `buildApp`, so its writes replan through the same `deps.replan` (the wake-up wrapper over `makeReplan` with the time-zone warn-once and `onCalendarLost`). Shutdown order unchanged (poller, wake-up, `app.close()`).
- **Identity sign-in.** The MCP Google sign-in (`exchangeIdentityCode`) never stores a refresh token or touches `autoScheduledCalendarId`, so it cannot trigger C11's "different account" case.

## Google behaviours the docs leave open, and how each is tolerated

| Behaviour | Tolerated by | Tested through |
|---|---|---|
| Is a DELETED event's id still reserved (re-insert → 409)? | `insertOrAdopt`: 409 → adopt with `status: confirmed`; if that write is refused, insert without an id | `eventStore.reserveDeletedIds` true/false |
| A PUT/PATCH to a deleted event: 404, 410, un-cancels it, or 200 leaving it cancelled? | 404/410 → insert without id. Un-cancels → adopted. 200-but-cancelled → the row stores a dead id; the next drift removes the row (not listed) and the engine re-places the block under a new row/id: heals in one cycle | `eventStore.writeToDeleted` notFound / gone / revives / staysCancelled |
| What does listing a DELETED calendar answer? | 404 and 410 are both candidates; only Calendars: get answering 404/410 confirms | `goneCalendarListing` notFound / gone; `calendarExistsAnswer` |
| 403 bodies for usage limits | parsed `reason`/`domain`; unparsed 403 = not transient | `google-client.test.ts`, `reconcile.test.ts` |

## Known limits

- Entries left behind by task/habit deletes made before C5 stay in Google until deleted by hand. A crash between C5's DB delete and its Google deletions orphans those events; a delete stops at its first Google failure (logged with the count left).
- Drift running at the moment of a delete can still fail that one cycle with NotFound (pre-existing); the next cycle is clean.
- **C7 × refused writes (open, owner decision pending, reproduced 2026-11-28).** Google answers drift's listing but refuses every write (503; the circuit opens). A mirrored row A at 09:00–10:00 must move to 10:00 for a new urgent task N: A's move is refused, so its row stays at 09:00, but N's row is saved at 09:00 (app first). Measured (core apply and a real reconcile over the store fake): after cycles 1–3 both rows sit at 09:00 (A mirrored, N un-mirrored); once both have begun (automatic tracking) both are frozen and each task is credited 60 minutes for the same hour; after recovery nothing changes (N is frozen and never sent; Google shows only A). The same scenario on the pre-C7 code: N has no row while writes are refused (its Google-first insert is refused), A is credited 60 and N 0, and at recovery N is created at 10:00. The PARTIAL variant (A's move refused with a row-scoped 403, N's insert accepted) produced the same overlap with both rows mirrored before this batch too (per-row isolation), on both builds.
- C9: an app event whose insert timed out keeps ids that may point at nothing; there is no retry for app events (as before), so it then stays unmirrored on Google.
- C10 holds only when the patch reaches Google: if `patchEvent` fails there is no re-write, and a sync that started between the row update and the patch, or any later full resync, puts Google's old values back (as before).
- C10: incremental sync never re-lists an event it skipped. A Google-side edit made in the same few seconds as the app edit, and listed in that window, is dropped; Google keeps the user's value until either side edits again ("the app's edit wins" for same-moment conflicts only). The guard needs the server clock and the sync clock to be the same host clock (they are: one process).
- C11: past rows on a lost calendar are not re-sent (history), nor is a running unpinned frozen piece; rows beyond the horizon are re-sent once they enter it. The `server.ts` wiring of the warn line has no test of its own.
- An adopted event (C6/C9) keeps any Google-side fields the user added; a block's PUT replaces them (blocks are wholly app-owned, as before).
- Begun habits still lose their task buffer at the next replan (item 9a, unchanged). A user whose Google grant was revoked is still polled and logs an error each interval (R29 follow-up, unchanged).

## Real-API probe list (throwaway account; never the owner's)

1. Insert with id `nrb<hex>` → 200; insert again → 409 `duplicate` (body shape).
2. Delete it, insert the same id again → 409 or 200 (settles "reserved").
3. PUT and PATCH the deleted id, with and without `status: "confirmed"` → 404, 410 or 200; does it reappear in a listing?
4. GET the deleted id → `status: cancelled`?
5. Listing with `timeMin` and no `showDeleted` excludes cancelled events (drift's assumption).
6. Delete a probe calendar: list its events (404 or 410?) and GET it (Calendars: get → 404?). Hide a calendar from the list: Calendars: get still 200?
7. Not provokable safely: 403 usage-limit bodies (docs only).

After deploying, in the owner's account (observe only): delete a test task with one future block and see its entry go; unpin a hand-placed future block and see it move; create an app event and see it exactly once; edit it in the app and see Google follow.
