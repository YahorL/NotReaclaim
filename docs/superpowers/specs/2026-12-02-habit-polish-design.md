# Habit polish — design (as built)

**Status:** all three built on `fix/habit-polish` (rebased on `3e538cd`). Item 2 was built after the owner's decision of 2026-12-02: "Stay on its day" (§2). An independent review then tightened §2 (the whole day is no room; the best slots survive a lower count) and §1 (a re-placed row is left alone); see "Review fixes" below.

**Scope:** `packages/scheduler` (`items.ts`), `packages/core` (`assemble.ts`, `compute.ts`) and tests. No db, google, server or web change.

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
  - an occurrence re-placed on the day of one of its rows (§2). The engine settles a row's day before any fresh occurrence, so a lower target would drop a fresh one, maybe one in its window, and not this one. One replan later the re-placed row is on the calendar, the reserve stays off, and the dropped occurrence comes back: the plan was not a fixed point. Found by the zero-churn probe with a meeting landing (seed 292); `compute.ts:144`;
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

**Rule** (`scheduler/src/items.ts`, the sticky-slot loop of `scheduleHabit`, as tightened by the review):
- **Placed:** the occurrence has a row for that day (un-begun and un-pinned rows included). It reaches the engine as an existing slot.
- **Tiers on its day:** only the tiers above the whole day count: its preferred window, then working hours (∩ category windows, as everywhere). A slot's rank is 1 inside the preferred window, 2 inside working hours, 3 anywhere else (the whole day, which starts at midnight).
- **Stays put** (still free, the right length) when it is at least as good as the best tier with room on its day: inside the preferred window; or inside working hours when the window has no room. A slot at rank 3 never stays on this ground.
- **Moves on its day** otherwise, into the best tier with room: its own day's preferred window (Review 18's reason, same day only), then its working hours. This covers a taken slot and a changed length too.
- **Another day** when neither has room on its day. The fresh loop places it: preferred windows of the days still open, then their working hours.
- **Kept when no day is better:** when no day has room above the whole day, the fresh loop keeps the slot (still free, right length) before its whole-day fallback. A midnight row does not hop to another midnight.
- **Whole day only:** a habit with no preference and no working hours on any day it may still use this period (a weekend-only habit) keeps the old rule. It stays put, or is re-placed on its own day.
  - Judged over the period, as the fresh loop sees it, not per day. Core clips today's working hours at `now` (`core/src/time-windows.ts:76`), so judged per day a weekday evening would look like a day without working hours, and A4 below would land at 20:05.
- **Near now:** fresh placement has no lead-time rule. The horizon starts at `now`, and a placement rounds up to the next 5 minutes. None was added: a same-day re-placement uses today's working hours clipped at `now`, exactly as a fresh placement does.
- **Fewer asked** (`perPeriod` lowered): the best slots survive, not the earliest. In-window slots first, then working hours, then the rest; ties go to the earliest.
- **Unchanged:**
  - the weekly count;
  - day-anchored keys (the occurrence keeps its day, so its key);
  - uncapped habits (no allowed windows, so no day): they keep the old rule.
- **Interplay:**
  - when the closed last day opens with a free preferred window, an occurrence on an earlier day now stays;
  - the tight-week reserve counts an occurrence already on the calendar as kept, and one re-placed on its row's day too (§1);
  - with Fill short gaps, tasks no longer shift into time freed by a jump.

**The reviewer's layouts** (prefers 07:00–08:00; working hours Mon–Fri 09:00–17:00), `3e538cd` → before the review fix → now:

| Layout | `3e538cd` | Before the fix | Now |
|---|---|---|---|
| A5: Tuesday's slot taken, its window booked, working hours full; Wed–Fri windows free | another day's window | Tue 00:00, and it stays | Wed 07:00 (another day's window) |
| A1: an old row at Tue 00:30, Tuesday's window booked, working hours free | another day's window | stays at 00:30 | Tue 09:00 (its own working hours) |
| A4: Mon 20:02, a meeting takes Monday's 21:00 slot | another day | Mon 20:05 | Tue 07:00 (no preference: Tue 09:00) |
| Saturday: its slot and window taken, no working hours that day | another day's window | Sat 00:00 | Tuesday's window |

**Rows sitting at 00:xx after deploy** (each is re-judged at the first replan):

| Habit | What its 00:xx row does |
|---|---|
| No preference | Moves into its own day's working hours when they have room. Otherwise it moves to another day's working hours. When no day has any, it stays put. On a day without working hours (a weekend) it moves to a weekday with free hours if the habit may use one this week; a weekend-only habit stays. |
| Preference, its window free | Moves into its own day's window (as before the fix). |
| Preference, window booked, working hours free | Moves into its own day's working hours. |
| Nothing better on its day | Moves to another day's window, or failing that its working hours. When no day has room above the whole day, it stays put (no hop to another midnight). |

A move on the same day keeps the row's key, so it is a Google update. A move to another day is one delete and one create.

**Existing assertions changed** (`scheduler/test/items.test.ts`, the R17/R18 sticky tests that encoded the cross-day move; no ordering test changed):

| Test | Old → new |
|---|---|
| "skips a slot whose length no longer matches chunkMs" | re-placed on day 0 09:00–11:00 → on its own day 1, 09:00–11:00 (renamed "…— on its own day") |
| "re-places a slot that lies outside every preferred window" | day 0 13:00 → its own day 1 13:00 |
| "re-places a slot that only partially overlaps a preferred window" | day 0 13:00 → its own day 1 13:00 |

**Tests.**
- `scheduler/test/habit-stay-on-day.test.ts`, 23 tests:
  - the 9 of the first build: stays put while its window is booked; moves into its own day's window when free; taken slot → same day; no room → another day; no longer eligible → another day; surplus removed; length change → same day; a habit with no preference keeps its day;
  - the review's layouts A1, A5, A4 (with and without a preference) and Saturday, all red first;
  - a midnight row kept when no day has better;
  - a no-preference midnight row moved into its day's working hours (red first);
  - a daily habit in A4 with no other day left: still Monday 20:05, as `3e538cd`;
  - "whole day only" judged over the week: a no-preference habit's Saturday row moves to a weekday with free working hours;
  - a weekend-only habit: stays put, and re-placed on its own day when taken;
  - fewer asked: 3 → 2 keeps Tue and Wed 07:00, not Mon 15:00 (red first); ties keep the earliest; working hours outrank the whole day (red first).
- `core/test/habit-polish.test.ts`:
  - the closed last day opens with a free preferred window while the occurrence sits on an earlier day. Red with the old scheduler; 0 deletes and 0 updates now;
  - a meeting lands on Monday's occurrence: Monday plus Tuesday's window, and the next replan changes nothing (the reserve fix, §1; red first).
- **Mutants** (review build; each killed):

  | Mutant | Tests that fail |
  |---|---|
  | no kept slot when no day is better | 1 |
  | "whole day only" judged per day | 3 |
  | "whole day only" never | 2 |
  | stays put only when strictly better | 4 |
  | whole day counted as room on its day | 6 |
  | earliest slots survive a lower count | 2 |
  | rank ignores working hours | 2 |
  | ties keep the latest | 2 |
  | stays put at any tier | 5 |
  | reserve ignores a re-placed row's day (core) | 1 |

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

## Review fixes (after the independent review)

1. **The whole day is not room on its day** (§2 rule). Before, a re-placement on its own day fell back to the whole day, and a slot stayed put before working hours were tried. So occurrences were crammed into midnight or into slots minutes from now, and stuck there (A1, A4, A5, Saturday above).
2. **The best slots survive a lower count.** Before, the sticky loop walked slots in start order and stopped at the target, so the earliest survived. 3 → 2 with Mon 15:00 (outside its booked window), Tue and Wed 07:00 kept Mon and Tue; now Tue and Wed.
3. **Known trade-off: staying on its day can cost a dated task some time.** The occurrence stays on its day in working hours, where `3e538cd` moved it to another day's preferred window, perhaps after the task's deadline. The task loses that working-hours time.
   - Seed 1525 (reviewer): the habit keeps Thu 08:00 in working hours; main moved it to Sunday's window.
   - Seed 2560: re-placed into Tuesday's working hours at 13:40; main moved it to Thursday's window, after a task's Thursday-morning deadline (+60 min).
   - Counts over 3,000 generated worlds, in the second plan (below):

     | Run | Worlds |
     |---|---|
     | normal | 1 |
     | normal, a meeting landed | 4 |
     | tight | 2 |
     | tight, a meeting landed | 16 |

     The landed cases are all the same: the meeting books the row's window, and the row moves into its own day's working hours (seeds 420, 681, 1028 traced).
4. **Reserve interplay** (§1): an occurrence re-placed on its row's day is left alone. Found by the zero-churn probe once meetings landed: `424c1f0` was not a fixed point in 15 / 3 / 20 worlds (normal+land / tight / tight+land), `3e538cd` and now in 0.

## Measurements (against a `3e538cd` build; review build)

Harness check: the rebuilt scripts reproduce the earlier figures for the pre-review build `424c1f0` (second plans differing from main 47 normal / 127 tight; churn 99/0/3 → 96/0/0, manual 130/271/34 → 97/172/1).

**3,000 generated worlds per run.** A first plan by `3e538cd` gives the rows; 9 hours later each build re-plans from them. "Landed": a meeting has landed on one future habit row first.

| Run | Differ from main | Main took one to another day, now kept on its day | Now to another day | Now within its day | Other |
|---|---|---|---|---|---|
| normal | 22 | 20 | 0 | 0 | 2 |
| normal, landed | 209 | 208 | 0 | 0 | 1 |
| tight | 49 | 25 | 7 | 1 | 16 |
| tight, landed | 185 | 166 | 3 | 4 | 12 |

- **"Other":**
  - seed 985: main moved an out-of-hours row within the whole day; now it keeps it, as nothing better is free;
  - seed 2627: the tight-week reserve (§1), the same as at `424c1f0`;
  - the other tight ones were not traced one by one this round. Seeds 62 and 391 were traced at `424c1f0` (reserve and fill-short-gaps re-cuts).
- **Habit blocks before 06:00** (main / `424c1f0` / now):

  | Run | First plan | Second plan |
  |---|---|---|
  | normal | 817 / 810 / 810 | 702 / 724 / 702 |
  | normal, landed | 817 / 810 / 810 | 800 / 827 / 800 |
  | tight | 2,055 / 1,996 / 1,996 | 1,705 / 1,766 / 1,694 |
  | tight, landed | 2,055 / 1,996 / 1,996 | 1,903 / 1,992 / 1,892 |

- **Dated tasks with more unscheduled time than main:**
  - single plan: 0 normal, 1 tight (seed 1387, +12 min, §1);
  - second plan: the review fix 3 counts above.
- **Zero churn** (each build re-plans its own second plan at the same instant): 0 worlds in every run, as main (`424c1f0`: 0 / 15 / 3 / 20).

**Churn, polled** (15 worlds × 3 days every 10 min; habit rows and task rows inserted / updated / deleted after the first plan; "landed": each poll a meeting lands 1 h – 4 days ahead with probability 0.15, 983 meetings in all). Habit rows before 06:00 are shown as distinct row positions written (at the end).

| Config | Habit rows main → now | Task rows main → now | Habit rows before 06:00 main → now |
|---|---|---|---|
| auto, buffer 10, one no-pref habit | 37/0/0 → 37/0/0 | 28/7/1 → 28/7/1 | 6 (6) → 6 (6) |
| … landed | 37/80/0 → 37/85/0 | 55/1109/77 → 55/1109/77 | 15 (14) → 15 (13) |
| auto, buffer 10, multi no-pref | 95/0/0 → 95/0/0 | 35/0/6 → 35/0/6 | 13 (13) → 13 (13) |
| … landed | 110/168/15 → 112/193/17 | 75/1416/125 → 75/1416/125 | 34 (30) → 35 (26) |
| auto, buffer 0, multi pref | 99/0/3 → 96/0/0 | 15/2/0 → 15/2/0 | 9 (9) → 9 (9) |
| … landed | 124/144/28 → 104/166/8 | 90/1710/115 → 91/1715/117 | 29 (24) → 29 (24) |
| auto, buffer 10, multi pref | 99/0/3 → 96/0/0 | 24/3/0 → 24/3/0 | 10 (10) → 10 (10) |
| … landed | 122/148/26 → 102/184/6 | 90/1435/129 → 90/1437/130 | 35 (29) → 35 (27) |
| auto, fill on, buffer 10, multi pref | 99/0/3 → 96/0/0 | 23/2/0 → 23/2/0 | 14 (14) → 14 (14) |
| … landed | 126/153/30 → 106/192/10 | 165/2533/164 → 166/2553/166 | 43 (38) → 45 (39) |
| auto, 3-day dated | 45/0/2 → 45/0/1 | 65/15/7 → 65/13/7 | 11 (11) → 11 (10) |
| … landed | 58/118/15 → 53/131/9 | 66/563/155 → 66/549/155 | 33 (25) → 33 (22) |
| auto, fill on, 3-day dated | 47/1/4 → 46/0/2 | 74/32/3 → 73/27/3 | 14 (12) → 14 (12) |
| … landed | 59/121/16 → 52/137/8 | 105/1012/181 → 101/985/180 | 39 (33) → 39 (31) |
| manual, buffer 0, multi pref | 130/271/34 → 106/214/10 | 70/6331/82 → 70/6334/82 | 23 (22) → 24 (22) |
| … landed | 127/287/31 → 112/263/16 | 120/3625/199 → 120/3624/199 | 45 (33) → 47 (35) |
| manual, buffer 10, multi pref | 127/272/31 → 98/237/2 | 80/5080/110 → 79/5076/109 | 23 (22) → 24 (23) |
| … landed | 129/252/33 → 105/263/9 | 106/2840/191 → 106/2853/192 | 44 (37) → 46 (34) |

- **Habit-warning polls:** 0 everywhere.
- **Automatic-mode habit deletes:** no longer 0 everywhere, and that is by design. A row leaves a day that has nothing better than the whole day for another day's window or working hours (one delete and one create). They stay below main's except multi no-pref landed (15 → 17).
- **Habit rows before 06:00:**
  - the 3,000-world plans never exceed main;
  - polled, the total of positions written is 440 → 449 and at the end 382 → 370;
  - six polled rows exceed main by 1–2 written, three of them at the end too (fill on landed 38 → 39, manual landed 33 → 35, manual buffer 10 22 → 23);
  - the traced ones (seeds 15 and 11) are path-dependent. Both builds put a habit on the whole day once working hours on every day it may still use are full; a habit kept on a crowded day (stay on its day) can make that happen to another habit on that day a poll earlier;
  - `424c1f0` exceeded main in more rows and by more (e.g. fill on landed 53 (46)).

## Earlier measurements (against a `4b51073` build, before the review fixes)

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

`core/test/habit-polish.test.ts`, 15 tests:
- the reserve's layout;
- a polled evening;
- the reserve not double-counted with a miss;
- an occurrence already on the calendar kept;
- no reserve when nothing is crowded (2 a week, Monday and Tuesday preferred free), with room to spare, when daily, or when not eligible;
- the late-evening layout;
- no hold-back when not eligible;
- the day after opening;
- stay on its day when the closed day opens (§2);
- a re-placed row left alone by the reserve (review fix 4).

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
- Staying on its day can cost a dated task some time (review fix 3).
- A habit kept on a crowded day can push another habit to the whole day a little sooner than main would (the polled before-06:00 counts above).
- No lead time from `now`: like a fresh placement, a re-placement into today's working hours can start at the next 5-minute mark.
