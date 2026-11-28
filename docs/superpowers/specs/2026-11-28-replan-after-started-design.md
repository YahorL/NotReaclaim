# Re-plan a task's rest once its Started block is over — design (as built)

**Status:** implemented on `fix/replan-after-started`.
**Scope:**
- `packages/core/src/assemble.ts`: the hold rule and key numbering.
- `packages/server/src/block-end-wake.ts` and `server.ts`: the block-end wake-up.
- Tests and docs.

No schema, scheduler, db, google-source or web change.

## 0. The problem

Since Review 16c, `assemble.ts` dropped from planning every task that had **ever** had a Started block (blocks read from the epoch). That made three things silently disappear, with no unscheduled warning and no at-risk flag:

- Stop a 60-minute task after 15 minutes: the other 45 were never planned again.
- "Start next" X → Y: X's rest was never planned again.
- Quick "Start next" removal on a task Started before: the task was left with no planned time.

Even an on-time Start on a 2-hour, two-part task swept the second part at the press, so 60 of 120 minutes were left on the calendar.

## 1. Owner decisions (2026-11-28)

| # | Question | Decision |
|---|---|---|
| Q1 | You press Start on one part of a task that has more parts planned later. What happens to those later parts while you work? | **They stay.** Nothing appears or disappears at the press. Time freed by a late Start is planned once the block ends. |
| Q2 | Who puts the leftover time back on the calendar when the Started block ends (or ends a few minutes after Stop, which rounds to the quarter hour)? | **The app, at that moment** (§3). |
| Q3 | After Stop, how soon may the rest be scheduled? | **Right away**, by the existing rules and buffers. A pause after an explicit Stop is a possible follow-up; it needs a "stopped" marker on the row. |
| Q4 | On deploy, every unfinished, ever-Started task with time left is planned again | **List them first** (§5), tidy up in the app, then merge. |

## 2. The rule (`core/src/assemble.ts`)

- **Held.** A task is held while it has a row with `startedAt != null && endsAt > now`.
  - This applies in both tracking modes, pinned or not, running or still ahead (a Started block dragged into tomorrow holds the task until it ends).
  - It is the web's "running Started block" rule (`currentOrNext.ts` `isRunningBlock`).
  - See `heldTaskIds`.
  - **Beyond the horizon.** The block read stops at the horizon end, so Started task rows that begin at or after it are read separately (`startedBeyond`; nothing else that reads the in-horizon rows changes, and they are never handed to the engine). They hold their task and keep their keys, and a pinned one covers its length like a pinned block inside the horizon. Before this, a Started block dragged beyond the horizon was neither, and its time was planned a second time today (fixed 2026-11-28 after review).
- **While held, nothing is added and nothing is removed.** The engine gets `min(remaining, plannedAhead)`.
  - `plannedAhead` is the total length of the task's rows that are un-pinned, never Started, not ended and not frozen.
  - In automatic tracking a begun row is frozen and already counts as coverage. In manual tracking an un-started row slides, so it counts until it ends.
  - **When `remaining > plannedAhead`** (a late Start pulled the block's start to round15(now), shedding duration), the difference is planned once the block is over.
  - **When the Start lengthens the block** (round15(now) lands before an off-grid start, up to 7.5 minutes earlier, end kept), `remaining` drops below `plannedAhead`, and the task's later parts **shrink at the press**. Nothing is created or deleted. Example: 09:05–10:05 Started at 09:06 → 09:00–10:05, so the later part goes 10:20–11:20 → 10:20–11:15.
  - Hand-placed (pinned) blocks of a held task are coverage, never "planned ahead".
  - **Unscheduled while held:** the task is reported only for the capped amount. A held task with nothing planned ahead is not reported while held.
- **Not held.** The whole `remaining = duration − spent − pinned coverage` is planned again, and is reported as unscheduled or at-risk when it does not fit. Undated tasks never are, as before.
  - Boundary: a Started block ending exactly at `now` is no longer held and counts as spent.
- **Keys.**
  - A task's pieces never take a `task:<id>:<i>` key held by one of its Started rows (running, ahead or ended).
  - If the at most `ceil(remaining / maxChunk)` pieces numbered from `firstChunkIndex` would take such a key, they are numbered after the highest one instead.
  - Why:
    - A reissued key would be released from a pinned Started row (a needless write and Google insert).
    - Worse, an **un-pinned** ended Started row (manual tracking, Unpin on its tile) would be **moved** to the new piece's place, destroying the tracked time.
  - A Started *later* piece, whose key lies above that range, leaves the earlier pieces' numbering alone, so they keep their rows and events.

**What the user sees** (default task buffer 0 unless stated):

- Start on time on the first of two parts: no write at the press, and the next part follows.
- Late Start 09:20 on 09:00–10:00 (→ 09:15–10:00), with parts at 10:10: nothing at the press. At 10:00 the 75 minutes left are re-planned after the trailing buffer (automatic) or from 10:00 (manual).
- Stop at 09:15 after Start at 09:00 (1-hour task): the 45 minutes are planned at Stop's own replan. Automatic mode with a 10-minute buffer places them at 09:25; manual mode places them at 09:15, sliding.
- Stop at 09:05: the 15-minute floor ends the block at 09:15, still ahead, so Stop's replan adds nothing. The wake-up at 09:15 plans the rest.
- "Start next" X → Y at 09:30: X's other 30 minutes are placed after Y.

## 3. The block-end wake-up (`server/src/block-end-wake.ts`)

**Wiring.** `server.ts` wraps the ONE `replan` (makeReplan's per-user serialised replan) with `withBlockEndWake`. Routes, POST /schedule/replan, the poller and the wake-up itself all use the wrapped one.

**Arming.** After every run of a user's replan, success or failure, the wrapper reads the user's rows from that replan's own `now`.
- It keeps **one** timer for the earliest `endsAt > now` among the user's Started task blocks, replacing any pending timer, or cancels it when there is none.
- Because arming happens after every replan, Start, Stop, drags, resizes and deletes re-arm it without any route knowing.
- Arming from the replan's clock, not the wall clock, means a block that ended while that replan was in flight still wakes the user.

**Firing.** At the end + 1 s (`WAKE_SLACK_MS`), it calls `replanAfterMutation` through the wrapped replan.
- That run is serialised and coalesced per user, uses Google `reconcile` if connected or `planLocally` otherwise, and emits `schedule.updated`.
- It then re-arms from its own clock, so only blocks ending after it can arm the next wake-up: no spinning.
- A failing replan or read is logged, never thrown, and the loop goes on.
- It then also announces `data.changed [tasks]` (`events.ts` `dataChanged`; the web invalidates the tasks query on it). The block just ended, so `GET /tasks` `spentMs` moved. This happens even when the replan failed.
- **Only the latest arm decides.** A per-user generation counter lets only the latest `arm` call set or cancel the timer, so an older read that resolves last cannot cancel a newer timer.

**Timers.**
- Timers are injectable (tests use a fake clock and queue).
- Real timers are `unref`'d.
- Delays are capped at the setTimeout limit and re-armed in steps.
- Everything is cleared on shutdown.

**Boot.** `armAtBoot` takes the rows of one query across users: Started task blocks ending after now.
- It filters them with the same rule (`nextStartedEndAfter`) and arms each user once.
- It is best effort: a failing query or arm is logged and never rejects `main`.

**Deleting a Started block.** `DELETE /schedule/:id` of a Started block (running, ahead or ended) requests the usual after-mutation replan once the row is deleted and announced.
- That releases its task right away (decision Q1/Q2: "ended or removed → planned again").
- The replan also re-arms or cancels the wake-up.
- Every other deleted block still triggers no replan (the earlier deliberate decision). The lock and Google choreography of the route are unchanged.
- Before this, the task stayed held until the stale timer fired at the block's OLD end.
- **What the user sees.** The replan puts the task's time back into the first free slot at once, and that is usually NOW. Example (buffer 0): a 2-hour task with parts 09:00–10:00 and 10:00–11:00, Started at 09:00; the user deletes that tile at 09:10.
  - A new, un-started tile 09:10–10:10 appears in the same place; it takes the freed engine key.
  - Part 2 moves to 10:10–11:10.
  - In automatic tracking the new tile counts from 09:10 once begun.
  - The 09:00–09:10 already worked is dropped from the record.
  - This follows from the owner's rule "ended or removed → planned again, right away". What deleting a block should mean stays an open question (§4).
- The decision reads the row under the lock, not the unlocked peek (pinned by a test that Starts or un-Starts the row while the DELETE waits for the lock).

**Not covered:**
- Several server processes would each fire. The replan queue and user lock already assume one process.

## 4. Known limits

- **Buffer 0 in automatic tracking.** A Stop that ends the block at `now` puts the rest straight back. It starts counting at once, and the top bar shows it running again. The same is already true for Stop on a never-Started piece. Accepted (Q3); a pause needs a stop marker.
- **Restarts.** Timers do not survive a restart, so boot re-arms every Started block still running or ahead. A Started block that ends WHILE the server is down is not armed (it has already ended): its task's rest is planned at the user's next replan (the next poll for Google users, the next edit or Re-plan otherwise).
- **Unpin on a Started tile** (pre-existing; this change leaves it **the same**, pinned by a test):
  - In manual tracking, an un-pinned Started block that is still running is swept by the next replan.
  - In automatic tracking, one still ahead is swept the same way.
  - The new key rule fixes the related worse case only: an un-pinned **ended** Started row is never moved.
  - Follow-up: treat Started rows like pinned ones in apply and assemble, or hide Unpin on Started tiles.
- **Un-pinned, keyed Started block ahead** (follows from the Unpin limit above).
  - A Started block holds its task anywhere ahead when it is pinned, or un-pinned without an engine key.
  - An un-pinned Started block that still holds an engine key is swept by the next replan.
  - Its task's time then appears only at the FOLLOWING replan: with no Started row left, the wake-up is cancelled, not armed.
  - Follow-up: treat Started rows like pinned ones in apply, or hide Unpin on Started tiles.
- **Arming is best effort.** After a transient DB error on the latest arming read, there may be no timer until the user's next replan (logged).
- **Open product question: what should deleting a block mean?** Today a deleted Started block's task is planned again at once, usually from now (§3), and the minutes worked on it are dropped. Deleting any other block plans nothing until the next replan.
- **Hand-placed never-Started blocks beyond the horizon** (pre-existing, not changed here): such a block is not read by assemble, so it does not cover its length, and that time can be planned again inside the horizon. Started blocks there are handled (§2).
- **Early Start moves pieces.** Early Start moves the block onto earlier time. The task's own later parts and other tasks re-flow like on any replan (updates, no create or delete). A Start that lengthens the block (§2) shrinks the later parts at the press instead.
- **Start on an off-grid planned start** (10:10 → 10:15) drops 5 minutes. This is the pre-existing `round15` behaviour.

## 5. Before merging: list the tasks that will be planned again (Q4)

These are the tasks that will be planned again at their user's next replan:
- status pending or scheduled;
- at least one Started block, none still running or ahead;
- time left.

A Started block anywhere ahead, beyond the horizon included, counts as "still running" here, and the app agrees: it holds the task (§2). The one exception is an un-pinned Started block that still holds an engine key: the next replan sweeps it, and its task is planned at the replan after that (§4).

`spent_min` is exactly the app's rule: every finished block in automatic tracking, only finished Started blocks with "Require Start to track" on. `left_min` is `total − spent`; the app also subtracts future pinned (hand-placed) blocks, so it may plan less.

Run on the production host from `/opt/notreclaim` (`docs/deploy/proxmox-setup.md`). It runs inside the `db` container, reads the user and database from the container's own environment, and runs read-only:

```sh
cd /opt/notreclaim && docker compose exec -T db sh -c 'PGOPTIONS="-c default_transaction_read_only=on" psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
SELECT u.email,
       t.title,
       t.status,
       t."dueBy"                                    AS due_by,
       t."durationMs" / 60000                       AS total_min,
       sp.spent_min,
       t."durationMs" / 60000 - sp.spent_min        AS left_min,
       st.last_started_end
FROM "Task" t
JOIN "User" u ON u.id = t."userId"
LEFT JOIN "Settings" s ON s."userId" = t."userId"
JOIN LATERAL (
  SELECT MAX(b."endsAt") AS last_started_end, BOOL_OR(b."endsAt" > now()) AS still_running
  FROM "ScheduledBlock" b
  WHERE b."taskId" = t.id AND b."startedAt" IS NOT NULL
) st ON st.last_started_end IS NOT NULL
CROSS JOIN LATERAL (
  SELECT COALESCE(ROUND(SUM(EXTRACT(EPOCH FROM b."endsAt" - b."startsAt")) / 60), 0)::int AS spent_min
  FROM "ScheduledBlock" b
  WHERE b."taskId" = t.id
    AND b."endsAt" <= now()
    AND (s."requireStartToTrack" IS NOT TRUE OR b."startedAt" IS NOT NULL)
) sp
WHERE t.status IN ('pending', 'scheduled')
  AND NOT st.still_running
  AND t."durationMs" / 60000 - sp.spent_min > 0
ORDER BY u.email, st.last_started_end;
SQL
```

**Validation (2026-11-28, local scratch database, fixtures through the repositories, deleted afterwards).** Only the two expected tasks came back:
- automatic: total 120, spent 45 (a 30-minute Started block plus a 15-minute finished auto block), left 75;
- manual: total 60, spent 15 (the 30-minute finished un-started block ignored), left 45.

Excluded as expected: a running Started block, a completed task, a never-Started task, a task with nothing left, and a Started block dragged ahead. Run through `psql` with the same `PGOPTIONS`, the statement succeeds, and any write is refused ("cannot execute … in a read-only transaction").

Past-due tasks in the list will show in the amber "unscheduled" banner and the ⚠ flag after the first replan. Undated ones fill free time by priority.

## 6. Tests

- `core/test/replan-after-started.test.ts`:
  - the hold rule in both modes;
  - the end boundary;
  - the cap;
  - a block still ahead;
  - planned-ahead in manual vs frozen;
  - key numbering;
  - unscheduled while held vs after;
  - timelines with a unique-key store and a counting mirror: on-time, late and early Start, Start on a later part, Stop at 09:15 and at 09:05, "Start next", removal, the Unpin-ended-row case, and the Unpin known limit.
- `core/test/assemble.test.ts`: the "excludes a task that has a started block" test is renamed (still ahead → held), plus an ended twin.
- `server/test/schedule.test.ts`: the old known limit is inverted (the removed block's task is re-planned); Stop then replan in both modes.
- `server/test/block-end-wake.test.ts`: arming, replacing, cancelling, the cap, an already-passed end, logged failures, stop, unref, re-arming from the replan's own clock, and the no-spin case after a failing replan.
  - Also: the tasks announcement after a successful or failed replan; two arms resolving out of order; `armAtBoot` arming the right users and logging a failing query.
- Review follow-ups (2026-11-28):
  - core: a Started block beyond the horizon, holding and covering, mutant-discriminating (once through the world harness, once through `planLocally`); a hand-placed block of a held task is not planned ahead; a lengthening Start shrinks the later part at the press;
  - core: an un-pinned Started block beyond the horizon holds but is not coverage (the pinned-only decision);
  - server: DELETE decides on the row read under the lock (the row Started, or no longer Started, while the request waited);
  - server: deleting a Started block replans right away (a real `makeReplan` + `planLocally` + wake-up), deleting a never-Started block still does not (pinned again in `write-order` with the unchanged trace).
- `google/test/reconcile-tracking.test.ts`:
  - "Start next" on a Started piece now inserts t1's rest once;
  - a late Start makes no Google write while it runs and inserts the rest once afterwards;
  - Stop inserts the rest once.
