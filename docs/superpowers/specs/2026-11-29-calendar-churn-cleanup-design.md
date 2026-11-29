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
  - The better tier is the habit's preferred window, or else that day's schedulable hours (working hours ∪ category windows, seen whole through an expansion one day past the horizon).
  - Closed means the day's allowed window and any preferred window on it are left out of the engine input (`habit-expansion.ts` `horizonEdgeDay`, `edgeTierEnd`, `withoutEdgeDay`; `assemble.ts`).
- A habit whose only tier that day IS the whole day (no preferred window, no schedulable hours, e.g. a weekend) does not hold the day back. It lands where it always did.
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
