# Calendar churn clean-up — design (as built)

**Status:** built on `chore/followups-2` (on `1650929`): parts A and B, then part C after the owner decision of 2026-11-30. **Scope:** `packages/core` (`assemble.ts`, `habit-expansion.ts`) and tests. No schema, scheduler, google, server or web change.

## A. Habits at the horizon's partial last day

**Found.**
- The horizon ends `horizonDays` × 24 h after now, so its last day is only partly inside it.
- On that day, a habit's preferred window and the working hours are often not inside the horizon yet. The engine's tier fallback (preferred → working hours → whole day) then placed the occurrence at **00:00** of that day.
  - A habit **with** a preferred window moved twice: into working hours once they were inside, then into its preferred window. That is 1 Google insert + 2 updates per habit per day.
  - A habit **without** a preferred window **stayed at 00:00 for good**: a still-valid slot is sticky.
- Measured over 30 continuous days polled every 10 minutes, one habit, no tasks. The numbers are the same in both tracking modes and with "Fill short gaps" on or off.

  | Habit | Writes (inserts / updates) | Occurrences at 00:00 |
  |---|---|---|
  | Daily, preferred 12:00–13:00 | 30 / 52 | — |
  | Weekdays, no preferred window | 22 / 0 | 22 of 27 |

**Rule.**
- The partial last day stays closed to habits until **every** active habit's better tier there is fully inside the horizon.
  - The tier that counts is the habit's LAST tier before the whole day: the later of its preferred window and that day's schedulable hours (working hours ∪ category windows, seen whole through an expansion one day past the horizon). Until review fix D.1 it was the preferred window alone.
  - Closed means the day's allowed window and any preferred window on it are left out of the engine input (`habit-expansion.ts` `horizonEdgeDay`, `edgeTierEnd`, `withoutEdgeDay`; `assemble.ts`).
- A habit whose only tier that day IS the whole day (no preferred window, no schedulable hours, e.g. a weekend) holds the day back only until one occurrence fits (D.4a). It lands where it always did.
- **Why all habits together.** If each habit waited only for itself, a habit placed there early would take a slot that a higher-priority habit claims as soon as its own window is inside, and have to move. Over 12 multi-habit runs of 21 days:

  | Version | Updates / deletes |
  |---|---|
  | `main` | 477 / 45 |
  | Per-habit rule | 42 / 6 |
  | All-habits rule | 24 / 0 |

- **Phantom warnings.** With the day out of `allowedWindows`, the period's capacity — and with it `periodTargets` (R27) — no longer counts it. So nothing is reported as missed for it.

**Result.**
- Over the same 30 days, each new occurrence is inserted once, where it stays: 0 updates and 0 deletes, in both modes, setting on or off. The weekday habit sits at 09:00, not 00:00.
- Compared with a `1650929` build over 5,000 generated inputs:
  - 2,070 differ only on the partial last day;
  - 0 have more unscheduled time, and 107 have less;
  - 26 differ before the partial last day, all with a 3-day horizon. There the last period also holds today: the occurrence that used to wait at 00:00 on the partial last day now goes to another day of the same week, by the same fallback.

## B. Writes shortly after a Started block ends

**Diagnosed, nothing changed.**
- Setup: 30 seeded days in automatic tracking, polled every 5 minutes on an off-grid clock, with an on-time Start at every piece and the block-end wake-up at end + 1 s.
- Every write near a block's end happens at the wake-up replan. None happens at the polls after it, and no row moves away and back.
- Classified per run (inserts / updates / deletes):

  | Class | Setting off | Setting on |
  |---|---|---|
  | (i) Released task's own rows | 20 / 20 / 0 | 15 / 31 / 0 |
  | (ii) Other tasks moved by the released rest | 0 / 5 / 0 | 1 / 11 / 1 |
  | (iii) Avoidable | none | none |

- Class (i) always comes with a change in the task's planned amount. Start snaps a block's start to the quarter hour (`startBlockPatch`), so a piece starting on a 5-minute mark gains or loses up to 7½ minutes at the press, and the hold rule plans that difference when the block ends. That can be a 5-minute piece below the min chunk: a remainder below min is one piece.
- 3 more inserts per run fell at a poll that coincided exactly with a block's end, before its wake-up. They are the same release.

## C. "N per week" counts what already happened (owner decision 2026-11-30, "It counts")

**Found.**
- A habit's weekly target subtracted only PINNED occurrences, so that a missed one could be
  re-placed later in the week. The app has no "done" state.
- So once an occurrence began, the week asked for N more. A "2 a week" habit eligible every day
  got one every day: 7 a week, measured over two weeks.

**Decision (2026-11-30).** Once an occurrence's time has come, it counts toward its week. A
skipped one is not made up later that week.

**Rule** (`assemble.ts`, the `occurrences` term of `periodTargets`;
`habit-expansion.ts` `currentWeekStart`). The current week's target is
`perPeriod − (occurrences that already happened this week) − (pinned occurrences still ahead)`,
then capped by the capacity term as before. What counts as "happened":

| Occurrence | Counts? |
|---|---|
| Ended, or running now (start ≤ now), pinned or not | Yes. Counted from the start of the ISO week `now` is in, which began before `now` (the period itself is clipped to start at `now`) |
| Pinned and already begun | Once, as happened |
| Pinned and still ahead | Once, as before |
| Pinned and starting exactly now | Once |
| Last week's | No |
| A past occurrence whose row was deleted (`DELETE /schedule/:id`) | No: the week asks for it again |

- **Habit rows are durable.** They are never swept: the manual-mode discard of un-started past
  blocks only removes task rows (`isDiscardableUnstarted` requires a `taskId`), and apply's sweep
  keeps begun habit rows. So "it counts" holds in both tracking modes.
- **Habit period types.** `HabitPeriod` has only `week`.
- **Unchanged.**
  - The capacity term and the R27 `ineligibilityShortfall`: a `perPeriod` above the eligible-day
    count still warns for the days that can never hold it.
  - Daily habits: they are already asked for at most the days left.
  - Future weeks: nothing has happened in them.

**Warnings.**
- "2 a week" with 2 done: nothing is planned, and nothing is reported.
- With 1 done and no room left that week, it warns for 1 (it warned for 2 before).

**Measured.**
- **Against the `f2da7de` build** (part A), over 5,000 generated inputs with past occurrences
  (some pinned) in the current week: 1,186 plans differ. Every one has a habit with
  `perPeriod < 7` that already had an occurrence this week. 0 have more unscheduled time, 38 have
  less.
- **Against the `1650929` build:** 2,812 differ. All are explained by part A (the partial last day,
  or the 3-day-horizon class) or by this rule. 0 have more unscheduled time, 143 have less.
- **The 12 multi-habit 21-day runs:**
  - before this rule: 459 inserts / 24 updates / 0 deletes;
  - after: 354 inserts, 0 updates, 0 deletes.
  - Every insert is a new occurrence placed once. There are fewer of them because no habit
    overshoots its weekly count any more.

## D. Review fixes (2026-11-30)

The independent review of `1650929..c748392` found one medium issue and several low ones. All of the following are fixed.

1. **A booked preferred window kept the old churn** (`habit-expansion.ts` `edgeTierEnd`).
   - The edge day opened when the preferred window was inside the horizon. If that window was booked, the occurrence fell back to working hours, still clipped at the horizon end: an insert at 00:00, then a move later.
   - The day now opens at the later of the preferred window and the day's schedulable hours, so the occurrence settles once.
   - Cost: occurrences on the last day appear at the end of the working day before, not earlier. Nothing is missed.
   - Test: a 07:00–07:30 preferred window under a daily 07:00–08:00 meeting, polled for 10 days, makes 0 updates and lands at 09:00.
2. **The no-preference fix had moved the churn onto task rows** (`assemble.ts`, task windows).
   - While the edge day is closed to habits, tasks keep off it too. A task really due on that day still uses it.
   - Test: a no-preference habit plus a task backlog over 3 polled days makes 0 task updates and deletes (it made 18 before), with "Fill short gaps" on or off.
3. **Re-closing deleted occurrences already on the day** (`assemble.ts`, `hasRowOnEdge`).
   - A habit that already has a row on the edge day keeps its window, so adding or editing a habit with a later window no longer deletes and re-creates them.
4. **Phantom "missed" warnings.**
   - (a) A whole-day-only habit now opens the day at its start plus the habit's length, instead of with a 2-minute window.
   - (b) A day counts as room in the week's capacity only when one occurrence still fits in what is left of it, so today's last minutes no longer count (`assemble.ts`, capacity).
5. **The week boundary is the user's zone.** New York tests: a Sunday evening, a Monday 00:30, and a DST week. The "week in UTC" mutant now fails all three.
6. **A shortened piece in a slot the horizon end bounds grew at every poll** (`scheduler/src/placement.ts`, `placeTaskPieces`).
   - It is no longer shortened into such a slot, whether the bound is the horizon end itself or a deadline at or past it (an undated task's deadline is the horizon end).
   - Flag off: 0 of 60,000 runs differ from the `1650929` build. Flag on: 261 of 20,000 inputs differ.
   - A rolling-horizon backlog in the committed simulation now resizes no piece; without the guard it resized 40 on the first seed.
7. **Wording** here and in `CLAUDE.md`.

**Re-measured churn** (15 generated worlds × 3 days, polled every 10 minutes; Google writes after the first plan, inserts / updates / deletes; "habit warn" = polls that reported a habit missed). Main is the `1650929` core and scheduler; before is `c748392`; after is this branch.

| Config | Habit rows main → before → after | Task rows main → before → after | Habit warn |
|---|---|---|---|
| auto, off, buffer 10, one no-pref habit | 49/0/0 → 37/0/0 → 37/0/0 | 28/47/0 → 28/38/1 → 28/28/1 | 114 → 0 → 0 |
| auto, off, buffer 10, multi no-pref | 170/28/18 → 95/0/0 → 95/0/0 | 38/136/5 → 40/41/11 → 35/12/6 | 338 → 0 → 0 |
| auto, off, buffer 0, multi pref | 155/157/15 → 99/12/3 → 99/0/3 | 23/91/8 → 24/52/9 → 21/48/6 | 287 → 0 → 0 |
| auto, off, buffer 10, multi pref | 154/168/15 → 99/16/3 → 99/0/3 | 36/66/12 → 38/49/14 → 31/44/7 | 340 → 0 → 0 |
| auto, fill on, buffer 10, multi pref | 152/157/16 → 100/13/4 → 100/0/4 | 45/127/18 → 43/106/17 → 35/52/9 | 340 → 0 → 0 |
| manual, off, buffer 0, multi pref | 182/510/44 → 131/302/35 → 130/271/34 | 57/6512/66 → 51/6517/63 → 78/6374/90 | 287 → 0 → 0 |
| manual, fill on, buffer 10, multi pref | 194/445/55 → 139/263/43 → 139/256/43 | 174/7060/175 → 170/6978/173 → 181/6622/184 | 340 → 0 → 0 |

**What remains, and why.**
- **Automatic task-row updates.** Most come from one pre-existing effect.
  - An undated task's tie in the engine's order is its fallback deadline, the horizon end.
  - Each day the horizon end passes a dated task's due time on the last day, the two swap order and re-flow.
  - With only undated tasks, the same configs make 1 / 12 / 24 task updates.
  - Possible follow-up: give undated tasks a tie of "last" in the engine instead of the horizon end.
- **Task pieces due on the last day.** These still use it, so a habit arriving there can push them.
- **The few habit deletes in automatic mode.** They are an occurrence on another day of that week, replaced by one in a newly opened day's free preferred window: one better placement.
- **Manual tracking.** Un-started pieces slide every poll, as before; those writes dominate.

## E. Second review fixes (2026-11-30)

1. **Keeping tasks off the closed last day cost dated tasks real capacity** (MEDIUM).
   - Where: `assemble.ts` (task clip, `edgeUnclippedWindows`) and `compute.ts` (`withDatedEdgeFallback`).
   - When the clipped plan leaves a DATED task short, the dated tasks are planned again with that day (undated ones stay off it), and that plan is used if it leaves less dated time unscheduled.
   - A task that already has a piece on the day is never clipped, so the choice does not flip from poll to poll, and re-closing does not move it.
   - Effect of the clip, measured against the same build without it over 3,000 generated worlds (1–14-day horizons, plus a tight-backlog variant):

     | Version | Worlds with more dated unscheduled time (normal / tight) |
     |---|---|
     | Without the fallback | 43 / 130 |
     | With the fallback | 0 / 0 |

   - Against `1650929`: 3 / 6 worlds still have more dated unscheduled time (95 / 214 min in all), and 51 / 568 have less. These are not the clip:
     - 8 of the 9 have "Fill short gaps" on and a task due at or after the horizon end. Main shortened its last piece into the slot the horizon end bounds, the piece that grew at every poll (D.6). That time is placed once the horizon has moved on.
     - 1 (fill off, 3-day horizon) is the 3-day-horizon habit class of part A.
       - A 3-a-week habit preferring 07:00 has the last day closed until its working hours end, so the week's target puts that occurrence on today's afternoon instead. That takes 30 minutes from a dated task.
       - Possible follow-up: on a tight week (every remaining day needed), keep one occurrence back for the closed day. **Closed by `2026-12-02-habit-polish-design.md` §1 (tight-week reserve).**
   - **Re-check fix (2026-11-30).** The fallback's second plan used to give the day back to the DATED tasks only.
     - That let a lower-priority dated task borrow it while it was closed, and lose it to a higher-priority undated task the moment it opened. Its pieces were deleted, every day.
       - The reviewer's layout: a 3-day horizon from Friday 08:02, with a habit preferring 22:00–22:30 that keeps Monday closed until Friday 22:30. U is undated, priority 1, 30 h. D is dated, priority 3, 10 h, due after the horizon.
     - The second plan now gives the day back to EVERY clipped task, so priority decides exactly as without the clip.
     - In the regression test, D had 8 deletes over Friday before; now it has 0, and D's and U's rows equal a world without the habit (no clip).
     - Both mutants fail a test: "only dated" fails this one; "only undated" fails the "gets that day back" test.
     - The comparison numbers above are unchanged by this fix:
       - the clip against the same build without it: 0 / 0;
       - against `1650929`: 3 / 6, attributed as above;
       - my churn harness's 3-day-horizon dated configs give the same numbers before and after (it does not happen to produce the borrowing layout).
2. **Short-horizon phantom, seed 2951** (LOW): known limit here; **closed by `2026-12-02-habit-polish-design.md` §3.**
   - Layout: a 2-day horizon, Tuesday 22:59. Two habits both prefer 23:00–24:00; h2 (30 min, priority 1) takes 23:00–23:30.
   - The week's capacity counts today's remaining 61 minutes as room for h1 (60 min), and the last day is closed until midnight, so h1 is reported missed until midnight.
   - Counting today's room as FREE time for that habit would need the engine's placement of higher-priority items, which assemble does not have. 1 world in 3,000.
3. **A row on the last day kept the habit's window after an edit** (`assemble.ts`, `hasRowOnEdge`).
   - Only a row inside the habit's CURRENT preferred window counts now.
   - Test: an edit to 22:00–22:30 at 18:02 never places the occurrence outside the new window, and it lands at 22:00 once that window is inside.
4. **Undated tasks sort last at equal priority and order** (`scheduler` `FlexibleTask.undated` and the comparator's tie; `core` marks them).
   - Their placement deadline is still the horizon end. The tie compare is the NaN-safe `compareSlack`.
   - The load-bearing ordering tests pass unchanged (scheduler 172, core 456).
   - Swap layout: undated A and B due next Monday 13:00, same priority, polled across Monday 13:00 → 0 updates and 0 deletes (35 before).
   - Engine comparison against `1650929` over 20,000 inputs: 1,194 plans differ. Every one has an undated and a dated task at equal priority and order, with the dated one due at or after the undated one's bound (the horizon end).
   - The "`a.tie − b.tie`" mutant survives because it is equivalent: `NaN || next` moves on to the id term, exactly as 0 does. The NaN-safe compare is kept for clarity (R25).
5. **Thinly covered rules got a second, differently shaped test.**
   - Task clip: an assemble-level test of the windows, the unclipped copies, a task due on the day, and no habits.
   - `hasRowOnEdge`: a task re-close test.
   - Capacity rule: Sunday 23:20 on a 7-day horizon.
   - Each mutant now fails 2 tests.
6. **Accepted limits from the final re-check.**
   - **Undated-last can cost a different dated task time.** In rare tight worlds (2 of 3,000), a dated task now placed ahead of an undated one takes time another dated task had.
   - **Editing the window of a habit that has a row on the last day** is now one delete plus one re-create once the new window is inside (E.3), instead of two moves.
7. **Known limit, possible follow-up: "preference beats stickiness".** **Closed by `2026-12-02-habit-polish-design.md` §2: owner decision 2026-12-02, "Stay on its day".**
   - An occurrence sitting outside its preferred window (e.g. pushed to working hours) moves to a newly opened day's free preferred window: 1 delete + 1 create.
   - It is a better placement, made once, and pre-existing.

**Churn re-measured** (15 worlds × 3 days, Google writes after the first plan, inserts / updates / deletes):

| Config | Task rows main → D (`c754015`) → E | Habit rows E | Habit warn E |
|---|---|---|---|
| auto, off, buffer 10, one no-pref habit | 28/47/0 → 28/28/1 → 28/7/1 | 37/0/0 | 0 |
| auto, off, buffer 10, multi no-pref | 38/136/5 → 35/12/6 → 35/0/6 | 95/0/0 | 0 |
| auto, off, buffer 0, multi pref | 23/91/8 → 21/48/6 → 15/2/0 | 99/0/3 | 0 |
| auto, off, buffer 10, multi pref | 36/66/12 → 31/44/7 → 24/3/0 | 99/0/3 | 0 |
| auto, fill on, buffer 10, multi pref | 45/127/18 → 35/52/9 → 23/2/0 | 99/0/3 | 0 |
| manual, off, buffer 0, multi pref | 57/6512/66 → 78/6374/90 → 70/6331/82 | 130/271/34 | 0 |
| manual, fill on, buffer 10, multi pref | 174/7060/175 → 181/6622/184 → 175/6572/179 | 139/256/43 | 0 |

The dated fallback gave back no measurable task churn. Most of the drop in automatic task updates comes from item 4.

## Tests

- `core/test/habit-horizon-edge.test.ts`:
  - the rule per tier: preferred window, working hours, category window, whole-day-only day, midnight horizon;
  - all-habits-together;
  - targets and no phantom warnings;
  - the 30-day simulation for 3 habit kinds × 2 tracking modes × "Fill short gaps" on/off.
- Red with the rule disabled: 12 of the first 18 tests fail.
- Mutants, each fails its tests:
  - no preferred tier → 6;
  - clipped envelope → 6;
  - a whole-day-only day dropped → 1;
  - the day closed only when every habit is unready (`some` → `every`) → 1.
- `core/test/habit-weekly-count.test.ts` (part C), 14 tests:
  - the happened rule: ended, running, a week that began before now, pinned past/running/ahead/exactly now, last week, never negative;
  - daily habits unchanged; the misconfiguration still warns;
  - "2 done → nothing"; "1 done, no room → warns for 1";
  - habit rows are not swept; a deleted row no longer counts;
  - a 2-week polled run: exactly 2 a week in both tracking modes.
- Red on the previous `assemble.ts`: 8 of 14.
- Mutants:
  - pinned counted twice → 1 fails;
  - "this week" taken as "today" → 7 fail;
  - happened not counted → 8 fail.
- Existing assertion changed: `core/test/assemble.test.ts` "merges begun … into consumedSlotTimes": `periodTargets[0]` 2 ("3 − 1 pinned") → 1 ("3 − 1 begun − 1 pinned").
- Review fixes (D): 5 more tests in `habit-horizon-edge.test.ts` and 3 in `habit-weekly-count.test.ts`; 1 in `scheduler/test/fill-short-gaps.test.ts`. Every one of them failed against its mutant:
  - preferred end only (D.1) → 2 fail;
  - tasks not kept off (D.2) → 1;
  - due-on-edge tasks kept off too → 1;
  - re-close removes rows (D.3) → 1;
  - whole-day-only opens at once (D.4a) → 1;
  - no one-occurrence check in capacity (D.4b) → 1;
  - week in UTC (D.5) → 3;
  - no horizon-end guard (D.6) → 1.
- Assertions changed in this branch's own tests:
  - "a habit with a preferred window…": it opened at 13:00, now 17:00 (the working hours end later);
  - the joint-rule test moved to a Saturday (no working hours), so the two preferred windows still decide;
  - "a day whose only tier is the whole day…" now also asserts it stays closed at 00:02.
