# Habit polish — design (as built)

**Status:** items 1 and 3 built on `fix/habit-polish` (on `4b51073`). Item 2 is waiting for an owner decision (§2).

**Scope:** `packages/core` (`assemble.ts`, `compute.ts`) and tests. No scheduler, db, google, server or web change.

Background: `2026-11-29-calendar-churn-cleanup-design.md` closes the horizon's partial last day to habits until every habit's last tier before the whole day is fully inside the horizon. Two of its known limits come from that closed day.

## 1. Tight-week reserve

**The case.** Seed 2530: a 3-day horizon, and the last day is closed until its working hours end.
- A "3 a week" habit preferring 07:00 has 3 days left before the closed day: today's afternoon, Wednesday and Thursday.
- The week's target asks for all three, so one occurrence lands this afternoon, outside its preferred window. It takes time from a dated task.

**Rule.**
- **Mark (assemble):** `assemble.ts:416` marks a habit as held back when it is eligible on the closed day, has no row there, and has no "not here" marker there. `assemble.ts:484` marks it `tight` when its week needs exactly the days left before that day.
- **Reserve (compute):** `compute.ts:126` (`withTightWeekReserve`) acts after the first engine run, on a tight held-back habit with an occurrence in a WORSE slot than its own. A worse slot is one outside its preferred window, or outside the schedulable hours for a habit without one. Such a habit asks its period for one fewer occurrence, and the plan is made again.
  - The engine places occurrences best slot first, so the occurrence dropped is the worst one.
  - The closed day gets it once it opens.
- **Left alone:**
  - an occurrence already on the calendar in that slot (reserving now would delete it, only to create one later);
  - a week with room to spare;
  - a week that needs more than all the days left;
  - a plan with no worse slot.

**Layout and result.**
- Tue 15:16, 3-day horizon, working hours 10:00–19:00:
  - before: this afternoon 15:20, Wednesday 07:00, Thursday 07:00;
  - now: Wednesday and Thursday 07:00, then Friday 07:00 once Friday opens (Tue 19:00).
- Polled through the evening: 3 occurrences that week, 0 updates, 0 deletes, never a warning.

## 2. "Preference beats stickiness" — QUESTION FOR THE OWNER (not built)

**What happens.**
- An occurrence placed OUTSIDE its preferred window is not sticky: when a day with a free preferred window opens (or the window frees up), it moves there.
- When the move is to another day, that is 1 Google delete + 1 create, and tasks re-flow into the freed time. Measured: about 2–3 habit deletes per 15 runs × 3 days.

**Why it is so (R18, 2026-08-11).** Review 18 made it deliberate: "a kept slot is valid only if it lies fully inside one of the habit's preferred windows … Without this, mis-placed habit blocks would be kept forever and the fix would never become visible." That reason still holds: an occurrence pushed out of its window by a meeting should go back in when the meeting is cancelled.

**Options.**

| Option | What the user sees |
|---|---|
| A. Keep it (today) | A habit that missed its preferred time moves to a better day as soon as one opens, sometimes switching days: a delete + create in Google. |
| B. Stay on its day; move back into the preferred window on THAT day only (recommended) | Each occurrence keeps its day once placed. If its own day's preferred window frees up, it moves there (an update); it never jumps to another day. The cross-day jumps go. |
| C. Never move a placed occurrence unless its slot becomes invalid | Fully stable, but an occurrence pushed out of its window stays there even after the window frees up. This undoes the R18 fix. |

## 3. Late-evening "missed" warning

**The case.** Seed 2951:
- a 2-day horizon at Tuesday 22:59;
- two habits both prefer 23:00–24:00 every day, and H2 (priority 1, 30 min) takes 23:00–23:30 tonight;
- H1 (60 min) cannot have tonight, and Thursday, the closed last day, stays closed until its 24:00 window end;
- H1 was reported missed until midnight. Main placed it on Thursday and did not warn.

**Rule** (`compute.ts:94`, `withoutEdgeHeldMisses`).
- A habit held back for the closed day is not reported missed for one occurrence of the period that holds that day: the day will offer it one once it opens.
- Placement is untouched: the engine's misses are its last attempts, so asking for one fewer would place exactly the same blocks. Only the warning changes.
- Not applied when that occurrence was already reserved (§1), so one miss is never set aside twice.
- Not applied for a habit not eligible on the closed day.
- If the day opens and cannot take it, the miss is reported then.

## Measurements (against a `4b51073` build)

**Plans for worlds without a held-back habit are byte-identical** (3,000 generated worlds per run, 1–14-day horizons):

| Run | Worlds with a habit held back | Plans that differ | Of those, with a held-back habit |
|---|---|---|---|
| normal | 1,703 | 84 | 84 |
| tight | 1,703 | 137 | 137 |

**Dated tasks with more unscheduled time than `4b51073`:**
- normal: 0 worlds (4 have less);
- tight: 1 world, +12 min (10 have less). That world is seed 1387, with "Fill short gaps" on. The reserve frees 30 minutes today, and the re-run cuts a dated task's pieces differently (60 instead of 57 minutes).

**Churn** (15 worlds × 3 days; Google inserts / updates / deletes after the first plan; habit-warning polls):

| Config | Habit rows main → now | Task rows main → now | Habit-warning polls |
|---|---|---|---|
| auto, off, buffer 10, one no-pref habit | 37/0/0 → 37/0/0 | 28/7/1 → 28/7/1 | 0 → 0 |
| auto, off, buffer 10, multi no-pref | 95/0/0 → 95/0/0 | 35/0/6 → 35/0/6 | 0 → 0 |
| auto, off, buffer 0, multi pref | 99/0/3 → 99/0/3 | 15/2/0 → 15/2/0 | 0 → 0 |
| auto, off, buffer 10, multi pref | 99/0/3 → 99/0/3 | 24/3/0 → 24/3/0 | 0 → 0 |
| auto, fill on, buffer 10, multi pref | 99/0/3 → 99/0/3 | 23/2/0 → 23/2/0 | 0 → 0 |
| auto, off, buffer 10, multi pref, 3-day dated | 45/0/2 → 46/0/2 | 65/15/7 → 65/15/7 | 0 → 0 |
| auto, fill on, buffer 10, multi pref, 3-day dated | 47/1/4 → 48/1/4 | 74/32/3 → 74/32/3 | 0 → 0 |
| manual, off, buffer 0, multi pref | 130/271/34 → 130/268/34 | 70/6331/82 → 70/6323/82 | 0 → 0 |

The remaining habit deletes in automatic mode are the item-2 jumps.

## Tests

`core/test/habit-polish.test.ts`, 12 tests:
- the reserve's layout;
- a polled evening;
- the reserve not double-counted with a miss;
- an occurrence already on the calendar kept;
- no reserve when nothing is crowded (2 a week, Monday and Tuesday preferred free), with room to spare, when daily, or when not eligible;
- the late-evening layout;
- no hold-back when not eligible;
- the day after opening.

Red first: the reserve and late-evening layouts.

**Mutants** — each fails these tests:

| Mutant | Tests that fail |
|---|---|
| reserve off | 2 |
| reserve without a worse slot | 1 |
| `tight` ignored | 5 |
| suppression off | 2 |
| reserved ignored by suppression | 1 |
| eligibility ignored | 1 |
| on-calendar slot not kept | 1 |

**No existing assertion changed.** The load-bearing ordering tests, the zero-churn simulations and the google pending-deletes tests pass unchanged. An earlier assemble-only version of the reserve held back even when nothing was crowded; the google tests caught it.

## Limits

- The reserve looks only at the habit's own slots. It does not tell whether a worse slot actually costs another item time.
- **Item 2 is open** (§2).
