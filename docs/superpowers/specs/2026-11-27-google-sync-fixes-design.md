# Google Calendar and Sync Fixes (B2c) — Design

**Status:** phase 1 (C1–C5) implemented on `fix/b2c-google-sync`. Phase 2 (C6–C10 and the lost-calendar fix) is **designed, not yet implemented**.
**Scope:** `packages/core`, `packages/google`, `packages/server`. Phase 1 has no scheduler, schema, migration or web change.
**Source:** the scoping pass of 2026-11-27 against `b93ae23` (every claim re-checked against the code before implementing).

## Owner decisions (2026-11-27)

| Question | Decision |
|---|---|
| Deleting a task or habit: what happens to its entries in Google Calendar? | **"Remove upcoming, keep past"**: upcoming and in-progress entries go, past ones stay as a record of the time spent. |
| Entries already left behind by deletes made before the fix | Left alone (deleted by hand). No sweep for "an event with no row": on the NotReclaim calendar it cannot tell leftovers from events the user typed there. |
| Unpinning a block that has already begun, or was Started | It **stays** where it is (its tracked time is safe). Only blocks that have not begun are removed and re-planned (extends F14 "unpin removes it + replans"). |
| When Google is failing, should newly planned blocks still appear in the app at once? | **"App first"**: yes; they reach Google when it recovers (phase 2, C7). |
| An app-created event edited in the app and in Google within minutes | **"The app's edit wins"** (phase 2, C10). |
| A deleted NotReclaim calendar stops every cycle for that user | **"Fix the lost calendar in this batch"** (phase 2). |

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

## Phase 2 — designed, not yet implemented

### C6 + C7 (item 2): deterministic event ids against duplicate events

- **Problem.** An insert that succeeds while storing its ids fails (a reset connection, a lost reply, a crash) leaves the row unmirrored; the next cycle inserts again: a duplicate event. Same for app events (`mirrorNewAppEvent` → `setGoogleIds`).
- **Design.** Client-chosen ids derived from the ROW id (`eventIdFor`: `nrb`/`nre` + the uuid without dashes, base32hex-safe; a hex fallback for other ids), never from `engineKey` (keys are reissued and handed between rows). `insertOrAdopt`: insert with the id; on 409 PUT (blocks) or PATCH (app events) the desired body with `status: "confirmed"` to that id; if that answers 404/410, insert without an id (bounded escape hatch).
- **C7, "App first":** the create branch becomes DB-first — create the row with null ids, then attach through the existing attach path. A Google failure leaves an unmirrored row (counted `attachFailed`) that the next cycle attaches, instead of no row (`createFailed`). Updates the "Google first" convention of the lost-edits spec.

### C8 (item 7): an update answered 404/410 replaces the row

- Only reachable for rows outside drift's window (beyond a shortened horizon, or past rows moved forward by a reissued key in manual tracking): today they fail `updateFailed` on every cycle, forever. Design: the mirror throws `MirrorEventGone`; apply deletes the row and creates the block anew in the same pass (a new row, so a new event id). The pinned pass keeps a 404 as a row failure (drift then honours the Google-side delete).

### C9 (item 3, hazard 6.4): duplicate row on `POST /calendar/events`

- A sync upsert landing between the insert and `setGoogleIds` creates a `source: google` row; `setGoogleIds` then hits the unique key and the app row stays unlinked. Design (after C6): pre-store the deterministic `nre…` id on the app row before the insert, then `insertOrAdopt(…, 'patch')`; clear the ids on a definite Google failure, keep them on a timeout.

### C10 (item 3, hazard 6.2): "The app's edit wins"

- A sync whose listing predates an app edit's PATCH can upsert the old times over the app row (permanent if the PATCH failed). Design: `upsertMany(…, { listedAt })` only overwrites an app row whose `updatedAt` is older than the listing; after a successful PATCH the route re-writes the merged fields once so `updatedAt` is later than any listing that predates it.

### C11 (item 9c): the lost calendar — "Fix the lost calendar in this batch"

- **Problem.** If the user deletes the NotReclaim calendar in Google, `ensureAutoScheduledCalendar` keeps returning the stored id, drift's listing of it fails, and every cycle (mutation, poll, manual Re-plan → 502) fails: that user's schedule stops updating for good.
- **Detection (`reconcile.ts` `isCalendarGone`).** Only drift's listing failing with a 404 `GoogleApiError` or a `SyncTokenExpiredError` (the client reports every listing 410 that way) is a *candidate*: Google does not document what listing a deleted calendar answers. It is then **confirmed** by a second, cheap, independent call on the calendar resource itself (`GoogleClient.calendarExists`, Calendars: get): only a 404/410 there counts. A calendar the user merely hid from their list still answers 200 (hiding changes the calendar-list entry, not the calendar). A timeout, 5xx, 429 or 403 from either call never counts; a failing confirmation acts on nothing and the listing error is thrown. A revoked grant fails at the token refresh, before any listing (and sets the broken-connection flag as before). Event-level 404s (writes) never reach this path.
- **Recovery (`forgetLostCalendar`), under the per-user lock** and only while the lost id is still the stored one (a recovery that already ran is not repeated): clear the Google ids of every one of the user's rows on that calendar (new `ScheduledBlockRepository.clearGoogleIdsForCalendar`, one `updateMany`; no schema change), THEN forget the stored id. In that order: a failure in between leaves the lost id stored, so the next cycle recovers again; the reverse would leave rows pointing at a calendar drift no longer lists, and drift would delete them. One warn line per recovery (`ReconcileDeps.onCalendarLost`, wired in `server.ts`: user, lost calendar id, rows cleared).
- **Re-sending.** After the lock, the ensure path creates a new calendar and drift lists it (empty). Rows with no ids are skipped by drift and re-sent by apply in the **same cycle** through the existing attach paths: upcoming engine rows (attach of an unchanged/changed never-mirrored row) and pinned rows inside the horizon (pinned pass), each under its row-derived id (C6; ids are unique per calendar, so the new calendar takes them). Not re-sent: past rows (their ids are cleared; history is not re-sent), a running unpinned frozen piece (neither the diff nor the pinned pass writes it), rows beyond the horizon until they enter it.
- **No loops, no duplicates.** At most one recovery per reconcile call: if the new calendar's listing fails too, that error is thrown. If creating the new calendar fails, the cycle fails with the rows cleared and the id forgotten; the next cycle's ensure creates it (no second warn). Two recoveries never run at once: every replan for a user goes through one per-user queue (`serialisePerUser`), and the stored-id check under the lock guards anything else. The next cycle lists the new calendar, finds every re-sent row, removes none.
- **Unaffected:** the inbound sync and the app-event mirror use the PRIMARY calendar only (`PRIMARY_CALENDAR_ID` in `sync.ts` and `google-writeback.ts`); the recovery touches `ScheduledBlock` rows on the lost calendar and the user's stored calendar id, never a `CalendarEvent` row.

## Known limits (after phase 1)

- Entries left behind by task/habit deletes made before C5 stay in Google until deleted by hand.
- A crash between C5's DB delete and its Google deletions orphans those events (as before).
- A task/habit delete stops at its first Google failure: the remaining events are left (logged with the count).
- Drift running at the moment of a delete can still fail that one cycle with NotFound (pre-existing); the next cycle is clean.
- The duplicate-event, out-of-window 404, app-event race and lost-calendar hazards above remain until phase 2.
- Begun habits still lose their task buffer at the next replan (item 9a, low severity, own design; unchanged).
- A user whose Google grant was revoked is still polled and logs an error each interval (R29 follow-up; unchanged).

## Real-environment checks (not wired here)

Google behaviours phase 2 depends on, to probe in a throwaway account: re-inserting a deleted event's id (409 or 200), PUT/PATCH to a deleted id, GET of a deleted id, listing a deleted calendar (404 or 410). After deploying phase 1, in the owner's account (observe only): delete a test task with one future block and see its entry go; unpin a hand-placed future block and see it move and its old entry go.
