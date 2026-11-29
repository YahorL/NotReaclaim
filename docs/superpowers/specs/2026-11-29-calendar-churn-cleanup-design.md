# Calendar churn clean-up — design (as built)

**Status:** built on `chore/followups-2` (on `1650929`). **Scope:** `packages/core` (`assemble.ts`, `habit-expansion.ts`) and tests. No schema, scheduler, google, server or web change.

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

## Found, not changed (owner question)

A habit asks for `perPeriod` occurrences in the rest of each week **without subtracting the ones that already began**. `assemble.ts` subtracts only pinned occurrences, so that a missed one can be re-placed, and the app has no "done" state for an occurrence.

As a result, a habit set to 2 per week, eligible every day, gets an occurrence **every day**: 7 a week, measured over two weeks. In the multi-habit runs above, the remaining 24 updates come from such extra occurrences taking another habit's slot.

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
