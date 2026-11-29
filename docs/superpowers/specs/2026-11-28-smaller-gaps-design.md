# NotReclaim: fill short gaps with smaller task pieces ("use smaller gaps")

**Status (2026-11-28): BUILT on `feat/smaller-gaps`, setting off by default.**

**What was built.** The rest is cut into equal parts (owner decision, 2026-11-28; §0.5).
§B below describes the result and supersedes the original variant C wherever they differ.
§0 records the step-1 re-validation that led to the owner question.

The original spec (2026-11-24, updated 2026-11-25) follows unchanged from "Original spec" on.
Its line numbers and some of its statements about the code are stale; §0.2 lists what changed.

---

## B. As built (2026-11-28)

### B.1 Owner decisions

| Date | Decision |
|---|---|
| 2026-11-25 | D1–D5 of the original spec (§4.0): one global setting off by default, now-gap by tracking mode, higher priority wins, splitting across days allowed, habits never shortened. |
| 2026-11-28 | "Build it, global setting"; "Yes, priority wins"; now-gap: Require Start ON → rule (a), OFF → rule (b) (§0.1). |
| 2026-11-28 | **"Equal parts":** after a shortened piece, the rest of the task is split evenly, as the engine already does. Nothing changes when a piece begins or Start is pressed. "Round parts that stay" may come later as a separate change. |

### B.2 The rule, in plain words

Off (the default), nothing changes: the engine runs exactly the code it ran before.

On, each task piece is placed earliest-first as today, with one addition. When a free gap
comes before any gap the piece fits in whole, the piece may be shortened to fit that gap,
under these conditions:
- the shortened piece is never below the task's min chunk;
- its start and its length are on the 5-minute grid;
- it ends by the gap's end and the task's deadline;
- it leaves a rest that can still be cut into pieces between min and max.

After a shortened piece:
- The rest is split evenly, as a fresh task of that size would be. Pieces like 37½ min are
  possible; the even split already made 43 m 20 s pieces for a 2 h 10 m task.
- The task's later pieces only go **later in time**.

Other rules:
- A task that cannot be cut into [min, max] pieces at all is never shortened. That covers
  "min wins" (e.g. min = max = 60 with 90 left), an unsplit task, and a remainder below min.
- Higher priority still wins: a higher-priority task may shorten into an earlier gap, taking
  it from a lower-priority task.
- Habits are never shortened.
- **The gap that starts now:**
  - With Require Start on (manual tracking), it takes full pieces only. The smaller pieces of a
    re-split rest are not placed there either.
  - Since the review fix of 2026-11-29 (B.7), the same applies to every gap that starts right
    behind something that slides along with now.
  - With Require Start off (automatic tracking), it is treated like any other gap. A piece placed
    there starts at the next 5-minute mark, begins within 5 minutes, and is then frozen by
    automatic tracking.

### B.3 Why "later in time" after a shortening (added while building)

- **Without the rule.** A small piece of the re-split rest could go back into an earlier gap
  that the first, bigger piece had to skip. In manual mode that is the gap that starts now (the
  "leak" the original §4.1 accepted). Then the task's pieces no longer ran in key (placement)
  order.
- **The cost of that.** Pressing Start on the earliest piece re-cut the rest, which the
  acceptance test caught (2 updates).
- **What the rule gives.** Key order equals time order. The rest after the earliest piece is
  exactly what a fresh plan of that rest gives, so a piece beginning or being Started writes
  nothing, in both modes. It also makes rule (a) literal: the gap that starts now only ever
  holds full-size pieces.
- **Its cost.** A rare small piece does not go back to fill an earlier gap.
- **Nothing else measurably changed.** The 4,000-day measurement in B.5 gives the same numbers
  as the prototype without the rule.

### B.4 Keys (no renumbering, no collision)

- **Setting on.** Core no longer uses the `ceil(remaining / max)` range check, because a task
  can now have up to `floor(remaining / min)` pieces. Instead the engine numbers pieces from
  `firstChunkIndex` and **skips** every index held by one of the task's Started rows (new
  `FlexibleTask.skipChunkIndexes`). Since 2026-11-29 it also skips the indexes of the task's
  **pinned** never-Started rows, i.e. dragged pieces (B.7).
- **Why skipping.** A key is never reissued, whatever the piece count. Pressing Start on a
  later part also renumbers nothing.
- **What a wider bound would have cost.** Simulated over 23 early Starts on a later part, a
  widened bound (`floor(remaining / min)` with the old "number past the highest Started key")
  renumbered the task 20 times: 41 extra Google deletes + inserts. The skip rule renumbers 0
  times. The 5 creates or deletes left over all 23 presses are re-cuts of the moved rest (one
  piece more or fewer).
- **Setting off.** The old rule is untouched.

### B.5 Measured [ran]

- **Off.** Identical to the baseline engine (`b7fc1c2` build). That is 80,000 runs over
  20,000 generated inputs with pins, habits, buffers, windows, `firstChunkIndex` and odd
  clocks, comparing flag absent, false, and with `protectNowGap` only: 0 differ. The same
  harness flags 10,638 of the 20,000 days as different with the setting on.
- **On, 4,000-day set (§2), automatic tracking.**
  - Monday free time used: 55.7 % → 61.6 %.
  - Tasks with unplaced time: 851 → 706.
  - Mean planned finish −71 min: 38 % of tasks finish earlier, by 4 h 30 m on average;
    7 % finish later.
  - Pieces per task: 2.01 → 2.29.
- **Zero-churn criterion, as actually achieved.**
  - **Automatic tracking:** idle polls and a piece beginning write nothing.
    - 120 seeded polled days at engine level, with the freeze emulated.
    - 30 seeded polled days at core level, through compute + apply with a counting mirror.
    - Both show **0 writes** after the first plan, hand-overs of shortened pieces included.
    - **With a habit and a 10-minute task buffer:** 0 task-row writes too, but only since the
      habit-buffer fix (B.7). Before it there were 36 updates over 30 days with the setting off,
      and 2 inserts + 51 updates with it on.
    - The remaining habit-row writes are 24 updates over those 30 days. They are the same with
      the setting on or off and before or after the fix, and they are pre-existing on main.
      - **Cause: the rolling horizon edge.** The occurrence on day +7 is first placed at 00:00 by
        the whole-day fallback. When that day's working hours enter the horizon, it moves there;
        when its preferred window enters, it moves again. That is 1 insert + 2 updates per habit
        per day.
      - Possible follow-up: do not place an occurrence on a day whose preferred window or working
        hours are not yet inside the horizon.
    - Automatic tracking with Started blocks: the idle writes that remain after Start presses
      all fall within 5 minutes of a Started block ending. That is the hold rule releasing the
      task's rest (`2026-11-28-replan-after-started-design.md`), pre-existing and the same
      without this setting.
  - On-time Start on the next piece, both modes: 0 writes on every seeded day, for pieces that
    start on the quarter hour.
  - Start on a piece that does NOT start on the quarter hour writes about as often with the
    setting off as on. It is a Start effect, not caused by this setting. Over 45 seeded days:
    - automatic: 18 writes / 31 presses off, 22 / 34 on;
    - manual: 26 / 31 off, 24 / 27 on.
  - **Manual tracking, idle polls: not zero, as without the setting.** Un-started pieces slide
    with every poll, and with the setting on there are more of them. Google writes over 30 seeded
    days polled every 5 minutes (inserts / updates / deletes):

    | Workload | Setting off | On, before the fix (B.7) | On, after |
    |---|---|---|---|
    | 1–2 tasks | 0 / 2,024 / 0 | 62 / 3,036 / 60 | 33 / 2,275 / 31 |
    | 2–4 tasks | 0 / 2,831 / 0 | 112 / 4,402 / 122 | 66 / 3,393 / 76 |

    - With the fix, manual mode writes **roughly 15–30 % more** than with the setting off: +16 %
      (1–2 tasks) and +25 % (2–4 tasks) in the tables above, and +29 % on the independent
      review's heavier workload.
    - Some of these writes are deletes and re-creates. They happen at polls where the sliding
      head piece jumps past a meeting and the rest is re-cut into a different number of pieces.
      On the heavier workload, creates + deletes are about 3× the setting-off count
      (110 → 350).
    - Before the fix, the independent review measured 21 / 4,719 / 89 off against
      222 / 8,685 / 368 on.
    - Automatic tracking stays at 0.
  - **Switching the setting on, then off, with a Started part:**
    - off: 4 updates and 1 delete;
    - on again: 4 updates and 1 insert;
    - no key collision, and the Started part never moved.

### B.6 Known limits

- **Equal parts can strand time the plain split would have placed.**
  - Example: a 135-min task at 30/60 with a 10-minute buffer.
  - Off, it is cut 45 + 45 + 45 and every part is placed.
  - On, 45 is placed, then 35 is shortened into a gap, and the 55-minute rest fits no later
    gap, so 55 min stay unplaced.
  - The independent review found this in 11 of 20,000 generated inputs.
- **Habits pushed out of their preferred window.**
  - A higher-priority task's shortened piece can take a slot that moves a habit out of its
    preferred window.
  - With the setting on (independent review): 505 of 20,677 preferred-window habit-days (2.4 %)
    are displaced and 89 gained. 293 of the 505 land outside working hours. **Zero** occurrences
    are missed.
- **Writes per changed poll.** With more pieces, a replan after a real change (a moved meeting,
  an edit) writes about 30–60 % more (independent review).
- **Odd lengths.** After a shortened piece the rest has even, not round, lengths, so two
  back-to-back parts can sit up to a few minutes apart (12:07½ then 12:10).
- **Start on an off-quarter start.** Start pulls the start to the nearest quarter hour. It can
  lengthen the block by up to 7½ minutes, and the hold rule then shrinks the later parts at the
  press. This is pre-existing (`2026-11-28-replan-after-started-design.md` §2), not caused by
  this setting. It is more visible now because shortened and re-split pieces start on 5-minute
  marks.
- **Manual mode.**
  - A gap piece planned earlier is gone at the first replan at or after its start unless it is
    Started first (§4.1 a).
  - Un-started pieces keep sliding, as without the setting, and since there are more of them,
    idle polls write roughly 15–30 % more to Google, some of it deletes and re-creates (B.5).
    Before B.7 it was about 50 % more.
  - A gap behind a piece pinned right at now (in practice, a piece just Started) also takes full
    pieces only. That piece does not slide, but before the press it did, so this keeps pressing
    Start write-free. The cost is that a short gap behind a running Started piece stays unfilled
    until it ends.
  - The pieces may also be re-cut while they slide (occasional inserts and deletes).
- **Early Start on a later part.** The rest re-flows (updates). It may also be re-cut into one
  piece more or fewer, which is a single create or delete.
- **Lower priorities.** A higher-priority task can take a gap a lower-priority one used to get
  (D3), and can move a habit's sticky slot (H1). Habit miss counts were not measured.
- **Google.** More, shorter events (2.29 vs 2.01 per task). Mutation-driven replans move more
  pieces (§2: about +27–40 % updates).
- **Placement.** The setting is per user, not per task. Per task, "Split up = off" (min = max
  = duration) already opts a task out.

### B.7 Review fixes (2026-11-29, after the independent review)

- **Manual tracking: no shortened piece behind a sliding piece.** `placement.ts`
  `slidingFrontier`, `placeTaskPieces`; `schedule.ts`.
  - The problem: rule (a) protected only the free slot that starts exactly at now. An un-started
    piece in that slot slides every poll, and so does the gap behind it. A shortened piece in
    that gap shrank every poll, its task's rest was re-cut each time, and it was finally deleted.
  - Now the protected region follows the sliding chain. A placement that starts at or before
    the frontier (on the 5-minute grid) pushes the frontier to its end plus the buffer.
  - What extends the frontier:
    - an un-started task piece;
    - a habit, but only when it sits behind something already sliding (one placed at now does
      not slide: it is sticky, then frozen once begun);
    - a pinned block at the frontier, a Started piece in practice, so that pressing Start does
      not re-plan what is behind it (the chain is the same before and after the press).
  - Items are placed in priority order, so only items placed after a sliding piece extend the
    chain. A higher-priority item placed earlier is not pushed by it: the sliding piece jumps
    instead.
  - Automatic tracking is unchanged.
  - Reviewer's layout: manual tracking, buffer 0, now 09:00. A is priority 1, 60 min at 30/60;
    B is priority 2, 120 min at 15/60; a meeting runs 10:40–17:00.
    - Before: B's gap piece went 10:00–10:40, 10:05–10:40, … 10:25–10:40, then was deleted at 09:30.
    - Now: B is planned on Tuesday, and polling writes exactly what it writes with the setting off.
- **A begun habit keeps its task buffer.** `assemble.ts`, `habit-running:` / `habit-tail:`.
  - This fixes behaviour **with the setting off too**.
  - Before: a running habit went to the engine as raw busy time, and an ended one as nothing. So
    the ±task buffer the engine had reserved around it was freed at its start and at its end, and
    the task piece behind it moved up by one buffer. With the setting on, the task's whole rest
    was re-cut.
  - Now, in both tracking modes, mirroring `task-tail:`:
    - a running un-pinned occurrence is busy with ± the task buffer;
    - an occurrence that ended (pinned or not) keeps `[end, end + buffer)` busy, also when it
      ended exactly at now.
  - The meeting buffer never pads a habit.
  - A habit's own row is not touched. Its occurrences are one per day, so the padding never
    reaches its next occurrence.
- **Dragged pieces keep their key.** With the setting on, the keys of a task's pinned
  never-Started rows are skipped like Started ones. Google writes on the replan after a drag,
  over 60 seeded days (inserts / updates / deletes):
  - off: 35 / 115 / 35;
  - on, before: 46 / 177 / 49;
  - on, after: 14 / 226 / 17.
  - Fewer inserts and deletes, more in-place updates: 257 writes in all against 272.
- **Help text** reworded to say what the user will notice. It no longer says "shorter than max",
  and it no longer claims work finishes earlier (7 % of tasks finish later).

---

## 0. Re-validation, 2026-11-28 (step 1)

### 0.1 Owner decisions in force (brief of 2026-11-28)

| # | Decision | Effect on this spec |
|---|---|---|
| 1 | "Build it, global setting": one user setting in Settings, off by default (today's behaviour). | Same as D1. New column `Settings.fillShortGaps Boolean @default(false)`. |
| 2 | "Yes, priority wins": a higher-priority task still takes the earlier gap, even if that splits it into smaller pieces. No reordering by fit. | Same as D3. The comparator (`schedule.ts` `work.sort`) is not touched. |
| 3 | The gap that starts at "now": "the option in the settings decides it: when it [Require Start to track] is enabled, it is your first suggestion; when it is off, it is the second". | §4.1 lists (a) "full pieces only in the now-gap" first and (b) "shorten there too" second. So **Require Start ON → (a)**, **OFF → (b)**: engine `protectNowGap = settings.requireStartToTrack`. This matches D2 and the brief's reading. (b) needed the tracking fix, which has shipped (`2026-11-25-automatic-tracking-freeze-design.md`). |

### 0.2 What in this spec is stale, and what replaces it

| Spec statement | Now | Consequence |
|---|---|---|
| Line numbers throughout | Moved. Current anchors: `placement.ts` `splitDuration` :14, `placeItem` :56 (fit :72, grid :85, reserve :93); `items.ts` `scheduleTask` :18, ids :23; `schedule.ts` sort :157, task call :179; `assemble.ts` frozen/pinned :137, task-tail :166, held :179, stable keys :207, piece bound :263, `blockBufferMs` :342; web defaults `settingsForm.ts:38-39`, `taskForm.ts:186-187` (still 30/120). | None. |
| §1.2 "Started blocks: any task with a `startedAt` block is left out of the engine completely" | Replaced by the hold rule (`2026-11-28-replan-after-started-design.md`): while a Started block runs or lies ahead, the engine gets `min(remaining, plannedAhead)`; afterwards the whole remainder is planned again. | Started tasks DO reach the engine, so they can be gap-filled. See §0.3 (the cap re-splits at the Start press). |
| §1.2 "In-progress auto piece slides" (B1/B2), §9 step 0 "prerequisite: the tracking fix" | Shipped. In automatic tracking a task row whose start has passed is frozen: busy with ±task buffer, its length counted, never moved or swept (`spent.ts` `isFrozenTaskRow`). A finished piece's trailing buffer stays busy (`task-tail:` fixed events). Stable keys shipped (`FlexibleTask.firstChunkIndex`). Manual tracking still slides un-started pieces (by design). | Automatic-mode now-gap rule (b) is now safe for the gap piece itself: it is placed at `ceil5(now)`, begins within 5 minutes and is then frozen. Verified by reasoning against `isFrozenTaskRow` (start ≤ now) and in simulation (§0.3). |
| §5 "If stable keys have landed, `placeTaskPieces` numbers its pieces from `firstChunkIndex`" | Ids are assigned in `scheduleTask` from the placement index plus `firstChunkIndex`, whatever produced the placements. | Nothing extra to do in the new placement function. |
| §1.4 / §5 keys: "only a change in the number of pieces creates or deletes rows" | Still true, but core now relies on a piece-count bound: `assemble.ts:263` `pieces = max(1, ceil(remaining / maxChunk))` decides whether a task's pieces would take a key held by one of its Started rows (then they are numbered past the highest one). With this feature a task can place up to `floor(remaining / min)` pieces, more than that bound. | Must change (§0.4), or a Started row's key could be reissued — moving an un-pinned ended Started row (destroying tracked time) or releasing a pinned one. |
| §7 "the existing 136 tests" | 137 scheduler tests. | None. |
| §5 server "`PUT /settings` already replans" | `PUT` and `PATCH /settings` both replan and announce `data.changed [settings, tasks, schedule]`; `publicSettings` strips only `requireStartSince`. | The new field passes through with a schema line. |
| §5 web "a checkbox under the chunk defaults" | After the liquid-glass redesign the chunk defaults and "Only count time after I press Start" live in the Settings page's **Scheduling** card (`SettingsForm.tsx`); its save PATCHes every field except the buffers (`useSaveSettingsMutation`). | The checkbox goes in that card, next to Require Start. |
| (not in spec) remote MCP connector | 14 tools (`registry.ts`). None of them exposes or changes settings. Some read stored settings internally: `create_task` takes the default chunk sizes, and `get_calendar` reads `requireStartToTrack` and passes the stored `settings` into `computeDesiredSchedule`. So its preview picks up the new setting with no change. | No MCP change needed. |

### 0.3 The blocking finding: variant C reshapes the rest of a task at every hand-over

**Mechanism [read].** Every replan hands the engine a fresh remainder,
`duration − spent − coverage` (`assemble.ts`). The engine does not know that an earlier run
shortened a piece. Variant C cuts a fresh remainder with today's even split
(`splitDuration`), and only switches to the greedy re-cut **within one run**, after it has
shortened a piece. Once the shortened piece begins, it is frozen (automatic tracking) or
pinned by Start (manual tracking, then capped by the hold rule). Its length becomes
coverage, and the next replan cuts the rest evenly again. That rest was planned with the
greedy cut, so it changes.

**Worked case [ran].** 30/60 chunks, 3 h task, hours 09–17, meeting 10:45–11:30, automatic
tracking, replanned every 5 minutes from 08:00:

| Replan | Variant C (as decided) | Even re-split ("A") |
|---|---|---|
| 08:00 | 09:00–10:00 · **10:00–10:45** · 11:30–12:15 (45) · 12:15–12:45 (30) | 09:00–10:00 · **10:00–10:45** · 11:30–12:07½ · 12:10–12:47½ |
| 10:00 (gap piece begins) | the last two become 11:30–12:07½ · 12:10–12:47½ (**2 updates**) | nothing changes |
| rest of the day | nothing | nothing |

The layout C settles on after the hand-over is exactly the even re-split's layout. C's round
45 + 30 lengths exist only in the plan shown before the gap piece begins.

**Random days [ran].** Both runs emulate automatic tracking at engine level:
- the engine is the 2026-11-24 copy, which differs from current `packages/scheduler/src`
  only in `firstChunkIndex`, so the script applies the key offset itself;
- the freeze, `task-tail`, coverage and stable-key rules are emulated;
- the day is replanned every 5 minutes.

The runs:
- **Run 1** (`t13.ts`): 400 days, one task, 30/60 chunks, meetings on a 15-minute grid, polls
  on the 5-minute grid.
  - Today's engine: **0** writes. Even re-split: **0** writes.
  - **Variant C: 279 updates and 3 creates, on 118 of the 400 days**, all at hand-overs.
- **Run 2** (`t14.ts`): 300 two-day scenarios, closer to real use.
  - Setup: 1–2 tasks; chunks 30/60, 45/60, 30/120, 15/45 or 25/50; meetings on a 5-minute
    grid; task buffers 0–15; poll clocks offset by 0 s, 61 s, 137 s or 222 s, as the real
    poller is.
  - Today's engine: **0** writes. Even re-split: **0** writes.
  - **Variant C: 322 updates, 9 creates and 4 deletes, on 93 of the 300 scenarios.**
- Run 2 also confirms rule (b) of §4.1 for automatic tracking: a gap piece placed at
  `ceil5(now)` in the now-gap produced no writes.

Manual tracking does the same at the Start press, through the hold rule's cap [inferred from
the rule; not simulated].

**Why it matters.**
- The tracking freeze and stable keys were built so that a piece beginning causes no
  calendar write (`tracking.test.ts` "a polled day": 0 writes).
- This spec's own promise (§8, automatic mode) was "an idle poll should write nothing, gap
  pieces included".
- C's reason 2 (§4.0, "keeps the 5-min grid for lengths") does not survive the first
  hand-over.

**Why it cannot be patched quietly.** The fixes are all user-visible:
- Re-cut the rest evenly. This is variant A, with the feasibility check kept.
- Cut every task greedily. This is variant B, already rejected because it changes every
  90-min task.
- Remember each task's cut between replans ("sticky task pieces"). That was left out of v1.

**Variant A, measured on the same 4,000-day set as §2 [ran]:**
- Identical to the plain-rule A row: Monday free time used 61.6 % (C: 62.1 %).
- Tasks with unplaced time: 706 (C: 659; off: 851).
- Mean finish −71 min (C: −79).
- Pieces per task 2.29 (same).
- Same as today whenever nothing is shortened. The even split is self-similar, so this
  holds, and the spec's earlier run found it on 200k re-splits.
- The scripts are `t6.ts` (the original, plus the `even-feasible` mode) and `t13.ts` /
  `t14.ts` (the hand-over runs), in the session scratchpad's `impl-gaps/sim/` (ephemeral).
  Run them with `GRIDRULE=1 NOWGUARD=none node --experimental-strip-types`.

### 0.4 Everything else re-validated, and the build plan (applies to either cut)

*As built, two points differ (§B): keys skip Started indexes instead of using a widened bound
(§B.4), and pieces after a shortening only go later in time (§B.3).*

- **Engine.**
  - New inputs `ScheduleInput.fillShortGaps?` and `protectNowGap?`, both absent = off.
  - `scheduleTask` branches to a new `placeTaskPieces`. With the flag off, the existing
    `splitDuration` + `placeItem` path runs unchanged.
  - The comparator, `placeItem`, `splitDuration` and habits are not touched.
  - The now-gap guard compares a slot's start with `input.horizon?.start`. Without a
    horizon there is no guard.
  - Legal shortened piece:
    - its start is on the 5-min grid;
    - its length is a 5-min multiple, at least min and below the target;
    - it ends by both the slot end and the deadline;
    - it leaves a remainder that can still be cut into `[min, max]` pieces.
  - A task that is already "min wins" is never shortened.
- **Keys.**
  - With the flag on, the piece bound at `assemble.ts:263` becomes `floor(remaining / min)`
    for a task that can be shortened; with the flag off it is unchanged.
  - Every piece is at least min unless the whole remainder is below min (then there is one
    piece), so no placed index can fall outside the checked range. The engine exports the
    bound, so core and engine agree, and a property test checks it.
  - Known cost: with the flag on, Start on a LATER part of a task renumbers the earlier parts
    more often. That is one Google delete + insert per part, once. The frozen-piece offset
    (`firstChunkIndex`) and apply's keyed diff assume no piece count.
- **Hold rule.**
  - While a Started block is held, the engine re-plans `min(remaining, plannedAhead)`.
  - With an even re-split the planned-ahead parts come back unchanged. With C they are
    re-cut at the press (§0.3).
- **Habits.** Unchanged: never shortened, placed through `placeItem` as today. A
  higher-priority task can still take a habit's sticky slot (H1, accepted). Habit miss
  counts were never measured.
- **Buffers.**
  - Unchanged rules: the fit ignores the task buffer, and placement reserves ±buffer.
  - Meetings are padded upstream.
  - `task-tail:` and `habit-running:` fixed events are busy time, so shortened pieces respect
    them.
- **Unscheduled / at-risk.** The amount can now be any length (it was a whole number of
  pieces). The banner formats any duration. The undated filter and the held cap are unchanged.
- **Google.**
  - Steady state: 0 writes (deterministic engine). The even re-split measured 0 in both
    polled runs of §0.3, hand-overs included. This was measured at engine level, not yet
    through core or Google.
  - Mutation-driven replans: about +27–40 % updates (§2, unchanged).
  - More, shorter events: 2.01 → 2.29 per task.
- **db.**
  - Migration `20261128000000_settings_fill_short_gaps`:
    `ALTER TABLE "Settings" ADD COLUMN "fillShortGaps" BOOLEAN NOT NULL DEFAULT false;`
  - The schema, `UpsertSettingsInput` and the typed fixtures get the field.
- **server.** `settingsFieldsSchema.fillShortGaps: z.boolean().optional()` (PUT and PATCH).
  `publicSettings` already passes it through.
- **web.**
  - Settings → Scheduling card: a checkbox under "Only count time after I press Start",
    labelled "Fill short gaps".
  - Help text: "Use free gaps shorter than a task's max chunk, never shorter than its min.
    Work finishes earlier, in more, shorter blocks."
  - Form state is optional and defaults to false, like `requireStartToTrack`.
- **Manual mode, accepted as in §4.1.** A gap piece planned earlier is gone at the first
  replan at or after its start, unless the user Starts it first.

### 0.5 Question for the owner — answered 2026-11-28: option 1, "Equal parts"

**When a task gets a shorter piece in a gap, how should the rest of that task be cut?**

| Option | What you see | Trade-off |
|---|---|---|
| **1. Equal parts (recommended)** | The rest is split into equal parts, like today's normal split. Parts can have odd lengths, e.g. 37½ min (today's app already makes 43 m 20 s parts for a 2 h 10 m task). Back-to-back parts can then sit a couple of minutes apart, because starts snap to 5 minutes (12:07½ then 12:10). Once planned, the parts stay put when the gap piece begins or you press Start on it (0 calendar writes in every simulated day). | Fills slightly fewer gaps. On 4,000 test days: 706 vs 659 tasks left with unplaced time (851 with the feature off), and work finishes 71 vs 79 min earlier on average. |
| 2. Round parts, as decided ("largest round pieces first") | The plan first shows round lengths (45 + 30). When the gap piece begins, or you press Start on it, the rest is recut into equal parts once (37½ + 37½), so those blocks visibly change and Google gets the updates. | The round lengths are temporary. In two simulations, 118 of 400 and 93 of 300 test days had such changes: 279 and 322 calendar updates (plus a few creates and deletes), where today there are none. |
| 3. Round parts that stay | Like 2, but the app remembers how each task was cut, so the round parts stay. | A bigger change. It needs stored state per task and was left out of the first version. |

**Recommendation: option 1.** It keeps the promise that a piece beginning changes nothing on
the calendar. It is also where option 2 ends up after the first hand-over anyway.

Nothing else is open. Once this is answered, the build follows §0.4 unchanged.

---

# Original spec (2026-11-24, updated 2026-11-25) — unchanged below; see §0.2 for what is stale


**Date:** 2026-11-24, updated 2026-11-25 with the owner's decisions.
**Status:** DECIDED, ready to plan. Nothing is built.
**Prerequisite:** `design-tracking-freeze.md`, which fixes the existing issues B1 and B2.
Automatic-tracking users need it before this feature is turned on.

**Evidence tags:**
- **[read]**: checked by reading the code.
- **[ran]**: checked by running the engine or core in a scratch copy (Appendix A, and
  Appendix A of the design file).
- **[inferred]**: reasoned, not checked.

Line numbers are against the working tree as of 2026-11-24. `packages/server` was being
refactored at the time, so its line numbers may shift. Core line numbers equal those in the
refactor worktree (`.claude/worktrees/refactor`).

## TL;DR

**The problem today.**
- A task's remaining time is cut into equal pieces **before** placement, and each piece needs
  a free slot at least as long as itself.
- So a 45-min gap is skipped by a 60-min piece, even when the task's minimum is 30. With
  30/60 settings, **Min duration almost never matters** [read].
- With the web's fallback defaults of 30/120 it matters even less (EX5). Those defaults are in
  `settingsForm.ts:38-39` and `taskForm.ts:186-187`. The per-user values stored in Settings
  were not read, so the examples use 30/60 except EX5.

**What we build: "shrink, then re-cut" (variant C)** behind a new per-user setting,
`Settings.fillShortGaps`, which is **off by default**.
- When the next piece doesn't fit the earliest gap but a legal shorter piece (≥ min) does, the
  scheduler places the shorter piece there and re-cuts the rest greedily.
- Higher priority wins.
- Habits are never shortened.
- A task may be split across days to start earlier.
- If no piece gets shortened, the output is identical to today's [ran].

**Measured on 4,000 random 3-day calendars** (30/60 chunks, one plan made at 08:00). These are
**planned** finish times, not actual ones [ran]:
- 38 % of tasks finish earlier, by 4 h 43 m on average among those tasks.
- 7 % finish later. Across all tasks placed in both runs the mean change is −79 min.
- 23 % fewer tasks are left with unscheduled time.
- Pieces per task go from 2.01 to 2.29.
- Google updates per mutation-driven replan go up 27–40 %.

**The gap containing `now` follows the existing "Require Start to track" setting (§4.1):**
- **On (manual):** only full pieces in the gap containing `now`.
- **Off (automatic):** a shortened piece may also go there. This is safe only after the
  tracking fix, which freezes a piece once it begins.
- B1 and B2 are now **confirmed** [ran]: on a polled account, automatic tracking records 0 h
  today. This makes the fix urgent on its own, independent of this feature.

**Order:**
1. The tracking fix (no migration).
2. Scheduler.
3. Core.
4. db + server + web: one migration, one checkbox.

Habits are untouched, and there is no per-task option.

---

## 1. Current behaviour

### 1.1 Sizing, order, placement

| Step | What happens | Where |
|---|---|---|
| Sizing | `splitDuration(d, max, min)` uses `n = ceil(d/max)` equal pieces (±1 ms). If `n·min > d` ("min wins"), it uses `n = max(1, floor(d/min))` instead, and those pieces may be **longer than max**. A task with `d ≤ max` is one piece. | `placement.ts:14-29` (min wins `:19-21`) [read] |
| Order | All tasks and habits go through one priority-ordered pass, sorted by `priority → sortOrder → claim → slack → tie(dueBy) → id`. Each item takes its time out of a shared free timeline. | `schedule.ts:128-187` (sort `:157-165`) [read] |
| Placement | `placeItem` takes each piece in order and picks the **earliest** candidate slot that satisfies `len ≥ size && start+size ≤ deadline`. The start is moved up to the 5-min grid only when the piece still fits (R24). The slot is then reserved as `[start−gap, end+gap]`. Pieces that fit nowhere go to `unplaced`. | `placement.ts:56-99` (fit `:72-74`, grid `:85-87`, reserve `:93-95`) [read] |
| Keys | Pieces get the id `task:<taskId>:<i>`, where `i` is the **placement index**. The index does not encode size or time. | `items.ts:22-29` [read] |

The fit test never looks at the buffer, which only affects the reservation. A piece can
therefore sit flush against a meeting's edge (`items.ts:131-133` comment) [read].

### 1.2 What else touches task piece placement

| Input | Effect today | Where |
|---|---|---|
| `meetingBufferMs` | Meetings are padded **upstream** (not `blocked` entries). This turns a 60-min hole between meetings into a 40-min slot when the buffer is 10. | `assemble.ts:85-92` [read] |
| `taskBufferMs` | Each placed or pinned task/habit block reserves ±gap. Meetings are not padded by it. | `schedule.ts:111-118`, `placement.ts:93-95` [read] |
| 5-min grid | Only starts are aligned, with a raw-start fallback for exact fits. Lengths are not aligned: the even split already produces 43 m 20 s pieces for 130/60 [ran]. | `placement.ts:31-37,85-87` |
| `dueBy` | Used as the placement deadline and as the comparator `tie`. Undated tasks get the horizon end. | `placement.ts:73`, `mappers.ts` `toFlexibleTask` [read] |
| `notBefore`, categories | Both become `allowedWindows`: category windows, clipped to `[notBefore, horizonEnd]`, then intersected with working hours (`confineTask`). | `assemble.ts:141-148`, `schedule.ts:104-107,126` [read] |
| Working hours | Expanded per timezone. Today's window starts at `max(start, now)`, so the slot you are in starts at `now`. | `time-windows.ts:76` [read] |
| Pinned blocks | Busy with ±gap. Their length counts as coverage, so the engine plans `remaining = duration − pinned − spent`. | `schedule.ts:115-118`, `assemble.ts:121-137` [read] |
| Started blocks | Any task with a `startedAt` block is left out of the engine completely (user-managed). Its other auto blocks get deleted. | `assemble.ts:116-118,133` [read] |
| Spent time | `computeSpentMs` = Σ **finished** blocks (all of them in auto mode, only started ones in manual mode). | `spent.ts:7-21` [read] |
| Habits | Placed in the same pass. Sticky `existingSlots` are kept only if they are still free when the habit's turn comes. A task that sorts ahead can take a habit's old slot. | `items.ts:219-240`, `schedule.ts:157-165` [read] |
| In-progress auto piece | The engine plans from `now` and has no idea a piece is running. An un-started piece slides forward with every replan, or jumps away once it no longer fits. **Confirmed in both modes** (Appendix B; fix in `design-tracking-freeze.md`). | `schedule.ts:123`, `assemble.ts:221` [read], t5 and core repro [ran] |

### 1.3 Unscheduled remainder and how it is shown

- `scheduleTask` sums the unplaced piece sizes into **one** row per task: `{remainingMs,
  reason:'insufficient free time before due date'}` (`items.ts:31-43`) [read].
- Core drops the rows for undated tasks (`compute.ts:13-22`) [read].
- The web shows these rows in two places [read]:
  - the amber banner (`Planner.tsx:170-171,231` → `unscheduledSummary.ts`);
  - the at-risk ⚠ on panel cards (`PlannerTaskPanel.tsx:104-110`), which only checks
    whether a row exists.
- Today `remainingMs` is always a whole number of pieces. With this feature it can be any
  5-min multiple. The banner formats any duration, so the UI does not change [read].

### 1.4 Keys, Google and churn

- `applyDesiredSchedule` diffs by `engineKey` (`apply.ts:89-102,119-179`) [read]:
  - same key with different times → in-place `updateEvent` (`reconcile.ts:59-64`);
  - new key → insert;
  - missing key → delete, for every row that has not ended yet. That includes an
    in-progress task row; past rows and begun habit rows are kept (`apply.ts:181-192`).
- Because a key is `task:<id>:<index>` and carries no size or time, **resizing a piece is
  one update, not a delete plus insert**. A design that makes sizes depend on gaps
  therefore **cannot** cause the "today's key embedded `now`" delete/re-insert storm. Only
  a change in the **number** of pieces creates or deletes rows (the tail index) [read].
- The real churn risk is updates: how many pieces move per replan. §2 has the numbers.
- Replans happen on every mutation and on the poll (`POLL_INTERVAL_MS`, default 300000,
  `server/src/config.ts:17`). The poll only covers Google-connected users
  (`poller.ts runPollCycle`; it was `scheduler.ts` before the refactor) [read].

### 1.5 Wasted gaps today (executed: unmodified engine copy)

Mon 2026-12-07, working hours 09–17, `now` 08:00, chunks 30/60.

- **EX1 (no buffers).** Meetings at 09:45–10:30, 11:15–12:00, 13:00–14:00, 14:45–15:30 and
  16:15–17:00 leave **four 45-min gaps and one 60-min gap**. Review (1 h, P1, due Mon) gets
  12:00–13:00. Report (3 h, P2) goes **entirely to Tuesday**. Monday uses 60 of its 240 free
  minutes.
- **EX2 (meetingBuffer 10).** Five 30/60-min meetings with 1 h holes between them become
  40-min slots. Slides (2 h, due Mon 17:00) is **120 min unscheduled**, and the amber
  banner shows, although 3 h 30 m is free (four 40-min slots and one of 50 min).
- **EX4 (deadline).** Invoice (1 h, due 12:00) has two 45-min gaps before its deadline and
  is **unscheduled**.

## 2. Design space

Shared rules for every variant:

- Only tasks are affected.
- **Legal shortened piece `p`:**
  - `min ≤ p < target`;
  - its start is on the 5-min grid and its length is a 5-min multiple (no raw-start
    fallback);
  - it ends by `min(slot.end, deadline)`;
  - it leaves behind a remainder that can still be cut into pieces within `[min, max]`.
    Formally: `rest = 0 or ceil(rest/max)·min ≤ rest`.
- "Leave ≥ min" alone is **not** enough when `min > max/2`. With 45/60, a 75-min rest
  cannot be cut legally. The first prototype produced 75-min pieces over max because of
  this; the feasibility check fixed it (0 violations across 11,866 tasks) [ran].
- A task whose whole remainder is already infeasible (the min-wins case) is never
  shortened.
- So no piece is ever below min unless the whole remainder is below min. That remainder is
  one piece, as today [ran: 0 violations].

| | A. shrink + even re-split | B. greedy pieces | **C. shrink + greedy re-cut** | D. rescue only |
|---|---|---|---|---|
| Rule | Target = first piece of `splitDuration(remaining)`. Shorten it when it doesn't fit. | Target = largest legal piece ≤ max. Shorten in gaps. No up-front split. | Targets = today's split until something is shortened. After that the remainder is re-cut greedily (largest legal 5-min multiples ≤ max). | Place as today. Only the would-be-unplaced rest goes through C. |
| Same as today when nothing is shortened | yes (200k random re-splits identical) | **no**: 90 m → 60+30 instead of 45+45 (EX3) | **yes** (0 of 3,000 random days differ) | yes |
| Off-grid lengths | **yes**: 120 m after a 45 piece → 37 m 30 s ×2 | no | no | no |
| Monday free time used (off: 55.7 %) | 61.6 % | 62.2 % | 62.1 % | 58.0 % |
| Tasks left with a remainder (off: 851) | 706 | 659 | 659 | 737 |
| Finish time, tasks placed in both | −71 min, 38 % earlier / 7 % later | −79, 45 % / 7 % | −79, 38 % / 7 % | +7, 0 % / 1 % |
| Pieces per task (off: 2.01) | 2.29 | 2.27 | 2.29 | 2.01 |
| Updates per replan when one meeting moves 15 min (off: 0.98) | 1.54 | 1.30 | 1.37 | 1.15 |
| Creates + deletes per replan for that move (off: 0.04) | 0.16 | 0.14 | 0.15 | 0.06 |
| Updates per 5-min poll, stateless, odd `now`, D2=exclude (off: 1.33) | 1.73 | 1.69 | 1.69 | 1.47 |

How the table was produced:

- All runs [ran] on synthetic days: 55 % meeting density, random task buffers 0–15 min,
  1–4 tasks, random deadlines, and **no habits or pins**.
  - Density, remainder and finish rows: t6, 4,000 three-day schedules at 30/60.
  - Churn rows: t3, 2,000 two-day schedules at 30/60, with D2(a) and grid rules on.
  - The 13.2 % and 2.8 % figures below: t7, 5,000 two-day schedules with mixed min/max.
  - Effects on habit miss counts were **not measured**; the habit claims rest on single
    cases.
- **Determinism:** every variant is a pure function of the engine input, with no
  randomness or clock reads. With D2(a) the output also depends on `horizon.start`, as
  everything already does through the working windows.
- A and B use the plain "rest ≥ min" legality, not the feasibility check.
- D re-sorts its pieces in the prototype, which renumbers keys, so its churn figures are
  slightly pessimistic.
- The "stateless" rows rerun the engine with only `now` moved. They do not model spent time
  or the DB diff.

Effects of variant C, by area:

- **Fragmentation.** More pieces, bounded by `floor(d/min)`. EX1: Review becomes 2×30
  (09:00, 10:30) **although a 60-min slot exists at 12:00**. Starting 3 h earlier costs one
  extra block. This is the core trade-off.
- **Lower-priority tasks.** Higher-priority work now takes small gaps that lower-priority
  work used to get. Across 11,866 tasks, 13.2 % ended with less unscheduled time and **2.8 %
  with more**. Example: a P1 task took the 45-min gap a P2 task used to fill [ran].
- **Deadlines.** Fewer misses overall (EX2, EX4), but see the 2.8 % above.
- **Task buffer.**
  - Shortened pieces usually sit between meetings, which `taskBufferMs` does not pad. EX1
    with a 10-min task buffer gives the same "after" layout as with none.
  - Next to another task, habit or pinned block they do pay it. B1: B gets 10:10–10:40
    after A ends at 10:00 [ran].
- **Habits.**
  - Not shortened, ever: a habit occurrence is a fixed `chunkMs`.
  - A higher-priority task can now shorten itself into a sub-max gap that holds a habit's
    sticky slot. That moves the habit, which costs one Google update. H1: Walk (P3) is
    pushed from 10:30 to 13:15 by Deck (P1) [ran].
  - Habits at equal priority still go first (`claim`).
- **Pinned and started blocks.** Unchanged. Pinned time reduces `remaining`, and a shortened
  piece can sit flush against a pinned block's buffer (P1 case: 12:00–12:50 before a 13:00
  pin with buffer 10) [ran]. Started tasks never reach the engine.
- **Stability.**
  - A shortened piece's length depends on its gap. Moving a meeting that bounds a gap
    resizes that piece plus the re-cut tail: typically 1–2 extra updates and occasionally
    a create or delete when the piece count changes.
  - Pieces earlier than the change stay put, as today.

**E. Scope options.** These can be combined with any rule above:

- (i) always on;
- (ii) a per-user setting;
- (iii) per task.

Per-task **opt-out already exists**: turning "Split up" off, or creating from the planner
popover, sets `min = max = duration` (`taskForm.ts:223`, `CreatePopover.tsx:119`), and such a
task can never be shortened [read; ran via the min-wins invariant].

## 3. "Min wins" and server validation

- Nothing changes in `splitDuration` or validation. `min ≤ max` stays enforced on create
  (`schemas.ts:32`), patch (`task-routes.ts:72-77`) and settings defaults
  (`schemas.ts:79-80`) [read].
- The feature reuses min and max with their current meanings. Min is "the smallest block
  I accept", which is what users already think it means.
- The feasibility rule makes min-wins tasks (e.g. min = max = 60 with 90 left) ineligible
  for shortening, so they behave exactly as today.
- No new validation is needed.

## 4. Decided design

### 4.0 The owner's decisions (2026-11-25, binding)

| # | Decision | Draft option it settles |
|---|---|---|
| D1 | **A global per-user setting, off by default.** "Split up = off" stays the per-task opt-out. | draft D1 (a) |
| D2 | **The gap containing `now` is decided by `requireStartToTrack`**, not by a new choice. On: full pieces only there. Off: fix B1 first, then allow shortening (§4.1). | draft D2 and D6 |
| D3 | **Higher priority wins:** a higher-priority task may take any gap ≥ its minimum piece (2.8 % of tasks lose time) [ran]. | draft D3 (a) |
| D4 | **Splitting across days just to start earlier is allowed** (EX1 Review, B1 example). D4(b) stays a possible follow-up. | draft D4 (a) |
| D5 | **Habits are never shortened.** | draft D5 (a) |

Build **variant C** for **tasks only**. Why C:
1. **Same as today unless a gap is actually filled** [ran]. Turning it on changes only days
   that have wasted gaps. B re-sizes every 90-min task.
2. It keeps the 5-min grid for starts **and** lengths. A produces 37 m 30 s pieces.
3. A shortened piece only affects the tail: the even sizes before it are kept, and only the
   remainder is re-cut.
4. It delivers earlier finishes, which D does not (+7 min).

**Smallest version:**
- One engine flag, `fillShortGaps`. When it is on, `scheduleTask` calls a new
  `placeTaskPieces`; when it is off, the existing `placeItem` path runs byte for byte
  (verified on 3,000 random days).
- One engine guard flag, `protectNowGap` (§4.1).
- Core passes both flags from Settings.
- One checkbox in the web Settings page.

### 4.1 The gap containing `now`, per tracking mode

**The now-gap** is the free slot whose start is `horizon.start` (= `now`).
- **Full pieces** in it are today's behaviour in both modes. They are placed at `ceil5(now)`.
- **A shortened piece** can only exist where the gap is shorter than the piece the task would
  otherwise use.

The trace below [ran, t11] is a 2 h 30/60 task with meetings 09:00–10:00 and 10:55–12:00,
planned at 09:50, then replanned every 5 min with no other change. It is the engine **without**
the tracking fix.

| `now` | Off | (a) full pieces only in the now-gap | (b) shorten there too, no freeze |
|---|---|---|---|
| 09:50 | 12:00–13:00, 13:00–14:00 | **10:00–10:55**, 12:00–12:35, 12:35–13:05 | same as (a) |
| 10:00 | unchanged | piece gone → 12–13, 13–14 (2 updates, 1 delete) | unchanged |
| 10:05 … 10:25 | unchanged | unchanged | piece shrinks 10:05→10:25 start, tail re-cut: 3 updates **per poll** |
| 10:30 | unchanged | unchanged | piece gone (2 updates, 1 delete) |
| Total 09:50–10:40 | 0 writes | 3 writes | 18 writes |

**Manual mode (`requireStartToTrack = true`): rule (a), full pieces only in the now-gap.**
- **The rule.** Shortened pieces go only into gaps that have not begun: in the engine,
  `slot.start > horizon.start`.
- **Why.** The tracking fix deliberately freezes **nothing** in manual mode. An un-started
  piece keeps sliding until the user presses Start (design-tracking-freeze Q1).
  - So a shortened now-gap piece would shrink at every poll, as in column (b).
  - It would cost about 3 updates per poll.
- **The known cost.** A gap piece planned earlier disappears at the first replan at or after
  its start, unless the user Starts it from the Next widget before that replan. That fits how
  manual users already work: nothing counts until Start.
- **The leak.** Measured at 1.69 vs 1.33 updates per poll (t12): after a gap piece is
  shortened elsewhere, the re-cut can yield a short piece that fits the now-gap "in full".
  That piece then slides like today's pieces. It is accepted: it is bounded by today's
  existing slide.

**Automatic mode (`requireStartToTrack = false`): rule (b) is allowed, once the tracking fix
is in.**
- **The rule.** No now-gap guard: the now-gap is treated like any other gap.
- **Why freezing makes it safe** [inferred from the engine rules, ran for full pieces]:
  - A piece placed in the now-gap starts at `ceil5(now)`, so it **begins within 5 minutes**.
  - Before it begins, a replan sees the same grid start and the same gap end. It therefore
    emits the same piece: same start, same legal length, no shrink.
  - At the first replan at or after its start, the freeze takes over:
    - the row is never moved or swept;
    - it is busy with its buffer;
    - its length counts as coverage;
    - when it ends, it counts as spent.
  - The shrink-per-poll of column (b) cannot happen, because shrinking needed the engine to
    re-plan a running piece.
  - The rule (a) penalty ("gone at its start") would now be pointless, and it would waste
    exactly the gap the feature exists to fill. So automatic mode does **not** need (a).
- **Without the freeze:**
  - under (a), a gap piece in automatic mode is planned away at the first poll after it
    begins, so it never completes;
  - under (b), it shrinks every poll and also never completes.
- **Therefore:** **do not ship `fillShortGaps` for automatic-mode users before the tracking
  fix.** Either land the fix first (recommended), or hide the checkbox while
  `requireStartToTrack` is off.

**Engine shape.**
- `ScheduleInput.protectNowGap?: boolean`, where absent means false.
- In `placeTaskPieces`, a candidate slot may take a shortened piece only if
  `!(protectNowGap && slot.start <= horizon.start)`.
- Core sets `protectNowGap: settings.requireStartToTrack`.
- When `fillShortGaps` is off, the flag has no effect.

**Left out of v1:**
- a per-task setting;
- habits;
- D as a second mode;
- merging back-to-back pieces of the same task (this already happens today, e.g.
  12:00–13:00 + 13:00–14:00);
- a "minimum useful piece" separate from min;
- D4(b) (not splitting across days just to start earlier);
- sticky task pieces.

## 5. Data model / API / UI

| Package | Change |
|---|---|
| scheduler | `ScheduleInput.fillShortGaps?: boolean` and `ScheduleInput.protectNowGap?: boolean` (both absent = off). `placeTaskPieces()` next to `placeItem` in `placement.ts`, with helpers `isCuttable(rest)` and `cutGreedy(rest)`. Branch in `items.ts scheduleTask`. `schedule.ts` passes both flags and `horizon.start`. If the tracking fix's "stable keys" (`FlexibleTask.firstChunkIndex`) has landed, `placeTaskPieces` numbers its pieces from it as well. |
| db | **New column `Settings.fillShortGaps Boolean @default(false)`**, with migration `<timestamp>_settings_fill_short_gaps`. It is additive with default false, so existing users see no change on deploy. The input type in `settings-repository.ts` gets the field. |
| core | `assemble.ts` adds, next to `blockBufferMs` (`:226`): `fillShortGaps: settings.fillShortGaps` and `protectNowGap: settings.requireStartToTrack`. |
| server | `settingsSchema`: `fillShortGaps: z.boolean().optional()` (as `requireStartToTrack`, `schemas.ts:76`). `PUT /settings` already replans (`settings-routes.ts:16-23`). |
| web | `types.ts`, `settingsForm.ts` and `SettingsForm.tsx`: a checkbox under the chunk defaults. Suggested label: **"Fill short gaps"**. Suggested help text: *"Use free gaps shorter than a task's max chunk, never shorter than its min. Work finishes earlier, in more, shorter blocks."* |

- **Per-task option:** it would need a `Task` column, drawer UI and API fields. That is not
  justified while "Split up = off" already opts a task out.
- **What the user sees after turning it on:** one replan. Days with wasted gaps get extra,
  shorter task blocks there, and Google gets the matching updates and inserts.
- **Migration:** production auto-deploys `main`, so this is a deliberate migration. It is
  additive and safe to roll forward, and a rollback leaves an unused column. The tracking fix
  itself needs **no** migration.

## 6. Before / after

All tables below are [ran]. "Today" comes from an unmodified engine copy; "After" comes
from the variant C prototype with D2a (the manual-mode rule; automatic mode differs only in
the gap containing `now`, which none of these examples use). Chunks are 30/60 except EX5.

**EX1:** meetings 09:45–10:30, 11:15–12:00, 13:00–14:00, 14:45–15:30, 16:15–17:00. Review
1 h P1 due Mon; Report 3 h P2 due Tue.

| Today | After |
|---|---|
| Mon 12:00–13:00 Review | Mon 09:00–09:30 Review · 10:30–11:00 Review |
| Tue 09:00–10:00 Report | Mon 12:00–13:00 Report · 14:00–14:45 Report · 15:30–16:15 Report |
| Tue 10:00–11:00 Report · 11:00–12:00 Report | Tue 09:00–09:30 Report |

- Report finishes Tue 09:30 instead of 12:00, and Monday uses 210 of 240 free minutes.
- Review is split in two (the trade-off).
- With taskBuffer 10, "After" is identical: the pieces touch only meetings. "Today" spaces
  Tuesday's pieces by 10 minutes.

**EX2:** meetingBuffer 10; meetings 09:00–09:30, 10:30–11:00, 12:00–13:00, 14:00–14:30,
15:30–16:00. Slides 2 h, due Mon 17:00.

| Today | After |
|---|---|
| unscheduled 120 m, amber banner | 09:40–10:20 · 11:10–11:50 · 13:10–13:50 (no banner) |

**EX4:** meetings 09:45–10:30, 11:15–12:00. Invoice 1 h, due 12:00.

| Today | After |
|---|---|
| unscheduled 60 m | 09:00–09:30 · 10:30–11:00 |

- Each 45-min gap takes only 30: 45 would leave 15 < min.

**B1:** taskBuffer 10, meeting 10:40–17:00. A 1 h P1, B 1 h P2.

| Today | After |
|---|---|
| Mon 09:00–10:00 A · Tue 09:00–10:00 B | Mon 09:00–10:00 A · **10:10–10:40 B** · Tue 09:00–09:30 B |

- The buffer is paid by the extra piece, and B is split across two days. Whether that is
  wanted was decision D4: **decided, allowed** (§4.0).

**EX3:** taskBuffer 15, Lunch habit, two tasks, no gaps under max. With C, **identical to
today**. With B, Spec 90 m changes from 45+45 to 60+30 (why B was rejected).

**EX5:** web fallback chunks 30/120. Report 2 h, EX1 meetings.

| Today | After |
|---|---|
| Tue 09:00–11:00 | Mon 09:00–09:45 · 10:30–11:15 · 12:00–12:30 |

## 7. Test plan

**Scheduler.** Add a new file; the existing 136 tests must stay **unmodified** and green.

- Unit tests:
  - EX1, EX2, EX4 and B1 as fixtures;
  - grid: a meeting starting at 10:47 gives a piece ending 10:45; odd `now`;
  - min-wins task never shortened (e.g. min = max = 60, d = 90);
  - unsplit task (min = max = d) never shortened;
  - remainder < min is one piece;
  - 45/60 with 180: no piece over 60, which tests the feasibility rule;
  - deadline cuts the last gap;
  - category or notBefore windows bound the gap;
  - `protectNowGap: true` (manual mode, D2a): the slot at `horizon.start` takes only full
    pieces;
  - `protectNowGap: false` (automatic mode): the same slot may take a shortened piece.
- Property tests over random days (the prototype runs these in Appendix A):
  - every piece ≥ min unless the task's remainder < min;
  - every piece ≤ max unless split is min-wins;
  - Σ placed + unscheduled = duration;
  - no overlaps with meetings, pins or each other;
  - spacing ≥ taskBuffer between task/habit blocks;
  - ends ≤ dueBy and inside the allowed windows;
  - **flag off → `JSON.stringify` equal to `placeItem` output**;
  - **flag on and nothing shortened → equal to off**.
- Key stability:
  - moving one non-adjacent meeting leaves every piece before it byte-identical;
  - rerunning with `now + 5 min` and D2a is a no-op, **provided** no piece is in progress
    and no gap starts in between. Even off is a no-op in only 46 % of random polls,
    because of today's slide.
- Note that keys follow placement order, not time order. With D2a a later piece can land
  earlier in the day (t12: `T0:1` at 10:25, `T0:0` at 12:15). Nothing reads key order
  [read: web does not parse `engineKey`].

**Core.**

- `assemble` passes `fillShortGaps` (both true and absent) and `protectNowGap` (equal to
  `requireStartToTrack`, in both modes).
- Using the `replan idempotence across a moving now` pattern (`core/test/apply.test.ts:629+`):
  a schedule with gap pieces, replanned 30 min later with unchanged data, gives 0 updates.
  Precondition: `now` and `now + 30 min` both lie before working hours or inside a meeting.
- **Now-gap, automatic mode** (needs the tracking fix):
  - a 45-min gap starting at `now` gets a shortened piece;
  - replans every 5 min across its start, through to its end: the piece never moves, never
    shrinks, makes 0 updates, and its length is spent at the end.
- **Now-gap, manual mode:**
  - the same day gives no shortened piece in the now-gap;
  - a gap piece planned earlier is gone at the first replan after its start unless Started;
  - Started → pinned → it stays.

**Server and web.**

- Settings schema accepts and round-trips the field.
- The SettingsForm checkbox round-trips.

**Live look** (geckodriver; restart Vite first):

- turning it on replans the planner, and the amber banner clears for EX2-like days;
- Google gets in-place updates, not delete/insert;
- **automatic mode:** one 5-min poll with no changes causes no writes, **including while a
  piece is running**;
- **automatic mode:** living through a now-gap piece leaves it in place, and its time is
  counted;
- **manual mode:** living through a gap piece behaves as in the trace in §4.1, column (a).

## 8. Decided (summary) and risks

**Decided:** D1–D5 in §4.0. D6 is no longer needed, because both modes are specified.
**No open product decisions remain for this feature.** The tracking fix has its own
(design-tracking-freeze §4).

**Risks**, re-checked assuming the tracking fix has landed:

- **Google volume per mutation-driven replan:** +27–40 % (one meeting moved 15 min: 0.98 →
  1.37 updates) [ran, t3]. Unchanged by the fix: these replans move pieces that have not
  begun.
- **Google volume per idle 5-min poll:**
  - *Manual mode:* as measured, 1.33 → 1.69 updates per poll [ran]. These come from today's
    slide of un-started pieces, which the fix deliberately keeps in manual mode.
  - *Automatic mode:* the stateless per-poll numbers above were measured **with** the slide,
    so they no longer apply.
    - With the fix, a running piece makes **0** updates [ran at core level, without this
      feature]. Before the fix, a 2 h task cost 159 Google updates on one polled day; after
      it, 0 with stable keys, or 1 insert + 1 delete per piece hand-over without them.
    - An idle poll should then write nothing, gap pieces included [inferred, §4.1].
    - **Not re-measured with this feature on.**
- **More, shorter blocks in the calendar:** 2.01 → 2.29 pieces per task [ran].
- **Lower-priority tasks:** 2.8 % end up with more unscheduled time (D3, accepted) [ran].
- **Back-to-back pieces:** the prototype's `cutGreedy` may produce back-to-back pieces of one
  task, e.g. 35+30 for 65 min.
- **Automatic-mode users before the fix lands:** gap pieces never complete (§4.1). Mitigated
  by the order in §9.

## 9. Size and order

0. **Prerequisite: the tracking fix** (`design-tracking-freeze.md`; no migration).
   - Freeze begun automatic-mode task rows, with B1 and B2 as one mechanism. Core is about
     40 lines plus tests.
   - "Stable keys" (`FlexibleTask.firstChunkIndex`, about 15 lines). If it lands first,
     `placeTaskPieces` must honour it.
   - Server: Stop the running piece on task completion.
   - Web: the top bar shows the frozen piece as "Now".
   - This is urgent independently of this feature: automatic tracking currently records 0 h
     on polled accounts.
1. **Scheduler.**
   - `placeTaskPieces`, `isCuttable` and `cutGreedy`: about 80 lines.
   - Wiring in `items.ts` and `schedule.ts`, including `protectNowGap`: about 15 lines.
   - Tests: about 250 lines.
   - Mergeable alone: nothing sets the flags.
2. **Core:** two lines plus tests. Still inert. The automatic-mode now-gap test needs step 0.
3. **db:** migration plus the repo type.
4. **server:** schema plus a test.
5. **web:** toggle plus a test.

Steps 3–5 ship together. If step 0 is not in production yet, the web hides the checkbox while
`requireStartToTrack` is off.

Roughly one focused session for steps 1–5, mostly tests. Step 0 is one more.

**Follow-ups:** D4(b) if the splits feel noisy.

---

## Appendix A — experiments (reproducible)

- Scratch dir:
  `/tmp/claude-1000/-home-nyx-ai-Projects-NotReclaim/fc764c3d-94f0-42ae-ba5e-34a436505fbc/scratchpad/gaps-spec/`
  (ephemeral).
- `base/` is a verbatim copy of `packages/scheduler/src` with `.js` imports rewritten to
  `.ts`. `proto/` is the same plus `flex.ts`.
- Run with `GRIDRULE=1 NOWGUARD=exclude node --experimental-strip-types t<N>.ts`.

| Script | What it checks |
|---|---|
| t9 | Off is identical to unmodified (3,000/3,000) |
| t2 / t7 | Invariants and regressions |
| t3 | Churn |
| t4 / t8 | Examples |
| t5 / t5b / t10 / t11 / t12 | The `now` edge |
| t6 | Finish times |

Variant C, as prototyped (`proto/flex.ts`):

```
queue = splitDuration(d, max, min); shrinkable = isCuttable(d) && d >= min
while remaining > 0:
  target = queue[0]
  for slot in candidates (earliest first):
    if slot fits target (today's exact test + R24 alignment): place target; queue.shift(); next
    if !shrinkable or (protectNowGap and slot.start <= now): continue   # D2a = manual mode
    a = ceil5(slot.start); p = largest 5-min multiple <= min(slot.end, deadline) - a, < target,
        >= min, with isCuttable(remaining - p)
    if p: place [a, a+p]; queue = cutGreedy(remaining - p); next
  none: stop, rest is unscheduled
isCuttable(y) = y == 0 || ceil(y/max)*min <= y
cutGreedy(x)  = largest 5-min multiple t <= max with isCuttable(x - t), repeated; splitDuration fallback
```

## Appendix B: existing tracking issues (CONFIRMED; moved to `design-tracking-freeze.md`)

**B1, running auto task pieces are not frozen:** confirmed in both modes. They slide with
`now`, or jump past the next meeting.

**B2, a finished auto row is moved into the future by key reuse:** confirmed. Its tracked time
is lost. `apply.test.ts:587` dates from before time tracking existed.

On a polled automatic-mode day, a 2 h task records 0 h and costs 159 Google updates [ran].

The design file holds:
- the evidence;
- the fix (freeze begun automatic-mode task rows, no schema change);
- the edge cases;
- the test plan;
- the owner questions.

This feature depends on it in automatic mode (§4.1, §9 step 0).
