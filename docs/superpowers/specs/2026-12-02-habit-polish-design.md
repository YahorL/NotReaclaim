# Habit polish — design (as built)

**Status:** all three built on `fix/habit-polish` (on `4b51073`). Item 2 was built after the owner's decision of 2026-12-02: "Stay on its day" (§2).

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

## 2. Stay on its day (owner decision 2026-12-02)

**Before.** An occurrence placed outside its preferred window was not sticky (Review 18). When a day with a free preferred window opened, or the window freed up elsewhere, the occurrence jumped there: 1 Google delete + 1 create, and tasks re-flowed into the freed time.

**Decision (2026-12-02): "Stay on its day."** Once placed, an occurrence keeps its DAY. It still moves back into its preferred window on that same day when the window frees up (Review 18's reason, same day only). The jumps to another day go away.

**Rule** (`scheduler/src/items.ts`, the sticky-slot loop of `scheduleHabit`):
- **Placed:** the occurrence has a row for that day (un-begun and un-pinned rows included). It reaches the engine as an existing slot.
- **Kept verbatim:** a slot that is still free, the right length, and inside the preferred window (or the habit has none). Unchanged from before.
- **Otherwise it stays on its day:**
  - its own day's preferred window, when free, beats the slot (a move);
  - else the slot stays put, when still free and the right length;
  - else it is re-placed on that day (working hours, then the whole day): its slot was taken, or the habit's length changed.
- **Another day** happens only when its day is impossible:
  - no longer eligible (habit edited);
  - a "not here" marker (core removes the day);
  - consumed;
  - no room at all on it.

  That is normal re-placement, one delete and one create, as before.
- **Unchanged:**
  - the weekly count;
  - surplus occurrences when `perPeriod` is lowered (the target still stops the loop);
  - day-anchored keys (the occurrence keeps its day, so its key);
  - uncapped habits (no allowed windows, so no day): they keep the old rule.
- **Interplay:**
  - when the closed last day opens with a free preferred window, an occurrence on an earlier day now stays;
  - the tight-week reserve counts an occurrence already on the calendar as kept;
  - with Fill short gaps, tasks no longer shift into time freed by a jump.

**Existing assertions changed** (`scheduler/test/items.test.ts`, the R17/R18 sticky tests that encoded the cross-day move; no ordering test changed):

| Test | Old → new |
|---|---|
| "skips a slot whose length no longer matches chunkMs" | re-placed on day 0 09:00–11:00 → on its own day 1, 09:00–11:00 (renamed "…— on its own day") |
| "re-places a slot that lies outside every preferred window" | day 0 13:00 → its own day 1 13:00 |
| "re-places a slot that only partially overlaps a preferred window" | day 0 13:00 → its own day 1 13:00 |

**Tests.**
- `scheduler/test/habit-stay-on-day.test.ts`, 9 tests:
  - stays put while its preferred window is booked, even when another day's window or an earlier slot that day is free;
  - moves into its own day's window when free;
  - taken slot → same day;
  - no room → another day;
  - no longer eligible → another day;
  - surplus removed;
  - length change → same day;
  - a habit with no preference keeps its day.
- `core/test/habit-polish.test.ts`: the closed last day opens with a free preferred window while the occurrence sits on an earlier day. Red with the old scheduler; 0 deletes, 0 updates now.
- **Mutants:**

  | Mutant | Tests that fail |
  |---|---|
  | day keeping off | 7 |
  | no same-day preferred move | 3 |
  | no stay-put | 1 |
  | no in-day re-placement | 7 |

**A fix found while measuring this** (`compute.ts`, the tight-week reserve): a preferred window too short to hold the occurrence is no yardstick, so such a habit is judged like one without a preference. Before, its working-hours slot counted as "worse" and the reserve held it back for nothing. Test plus mutant (1 fails).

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

**Stay on its day** (3,000 generated worlds; a first plan by `4b51073` gives the rows, then 9 hours later both builds re-plan from them):

| Run | Second plans that differ | Main moved an occurrence to another day | Main moved one within its day (kept now) | Tight-week reserve (§1) |
|---|---|---|---|---|
| normal | 47 | 43 | 3 | 1 |
| tight | 127 | 107 | 16 | 4 |

**Churn after all three items** (main → now, habit inserts/updates/deletes):

| Config | Habit rows |
|---|---|
| auto, off, buffer 0, multi pref | 99/0/3 → 96/0/0 |
| auto, off, buffer 10, multi pref | 99/0/3 → 96/0/0 |
| auto, fill on, buffer 10, multi pref | 99/0/3 → 96/0/0 |
| auto, off, 3-day dated | 45/0/2 → 44/0/0 |
| auto, fill on, 3-day dated | 47/1/4 → 44/0/0 |
| manual, off, buffer 0, multi pref | 130/271/34 → 97/172/1 |

- Automatic-mode habit deletes are 0 everywhere.
- Task rows are unchanged or lower (3-day dated: 15 → 13 and 32 → 28 updates).
- Habit-warning polls stay 0.
- **Plans for worlds without a held-back habit** are still byte-identical (fresh plans: 54 / 115 differ, all with a held-back habit).
- **Dated tasks with more unscheduled time than `4b51073`:** 0 normal, 1 tight (seed 1387, +12 min, as in §1).

### Before item 2 (items 1 and 3 only)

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
- Uncapped habits (no allowed windows) have no day to keep; they keep the old re-placement.
