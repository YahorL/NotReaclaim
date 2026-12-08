# After-work habit fallback — design (as built)

**Status:** built on `fix/midnight-fallback` (from `main` 2860302). Owner decisions of 2026-12-06, plus four more after the independent review of 2026-12-07 (D1–D4 below), final.

**Scope:** `packages/scheduler` (`types.ts`, `schedule.ts`, `placement.ts`, `items.ts`) and `packages/core` (`time-windows.ts`, `assemble.ts`, `habit-expansion.ts`, `compute.ts`), plus tests. No db, google, server or web change.

**The ticket.** "The whole-day fallback should avoid 00:00." When a habit fit neither its preferred window nor working hours, it went to the earliest free minute of the earliest open day. On every day but today that is midnight. Two effects:
1. habit rows at 00:00;
2. in manual tracking, a habit without a preferred window flipped between midnight and working hours as un-started task pieces slid forward with every poll.

## 1. The rule

When a habit fits neither its preferred window nor the schedulable hours (working hours ∪ category windows) on a day, it is placed **below** them on that day:
- **after work:** at the first free 5-minute mark after one of the day's **working blocks**, one task buffer after the block ends and (between blocks) one buffer before the next one starts. The earliest block first: the lunch gap of a split day, the time between a morning and an evening shift, then the evening up to midnight (D1, 2026-12-07);
- **before work,** only when all of those are full: just before the day's first block, as late as possible (one buffer before it starts, the start moved down to the 5-minute grid when it still fits, else the exact fit);
- **never before 06:00 local** (D3, 2026-12-07). Wall-clock in the user's zone, so a DST day keeps it. What fits nowhere from 06:00 on is not scheduled and is reported missed like any other occurrence;
- on a day **without working hours** (a weekend), after work starts at the **usual start of the working day**: the most common start among the working-hours entries, ties to the earliest; 09:00 for a user with none, and 09:00 too when that start would be before 06:00 (a night shift; D4, 2026-12-07). Before work on such a day is 06:00 up to the usual start;
- **only the working hours from Settings** define "after work" (D2, 2026-12-07). Category windows still count as schedulable hours (a habit is placed in them first), but they do not move "after work": with hours 09:00–17:00 and a 19:00–21:00 category window, a pushed-out habit lands at 17:10;
- a habit **with** a preferred time follows the same rule once its window and the hours are booked. Its own preferred window is never limited by the 06:00 floor: a habit preferring 05:00–05:30 is placed there.

Across days nothing changes: the earliest day with room wins, as before. Today is clipped at "now" as always, so after work it is the next 5-minute mark (as before); before work with the day booked it is now 17:10, not "now".

Because every after-work band keeps one buffer off the working blocks, a habit's own buffer never reaches into the Settings working hours, so task time there is not taken by construction. A band can overlap a category window, but only time that was too short to hold the habit there in the first place.

Engine slot ranks: 1 preferred window, 2 schedulable hours, **3 after work** (inside one of the day's bands), **4 anything else** (before work, or legacy rows).

### Re-judge (R)
A row before its day's bands (rank 4: one placed before work while every band was full) moves into **its own day's** first band with room once there is room. Same day, same occurrence key: one calendar update, never a delete and a create.

Otherwise it **stays on its day** (2026-12-07): its own day's preferred window and hours still pull it, but it is no longer sent to another day's window or hours. Before, such a row was deferred to other days first — which disagreed with the own-day re-place of a taken row below: a taken Tue 17:10 row went to Tue 08:20 (its own day, evening full) and the next run moved it to Monday 09:00, a write at a second replan with nothing changed. A scheduler test pins the fixed point.

### Never kept before 06:00
A row below the tiers above that starts before 06:00 (a 00:xx row left by the old rule) is not kept: it is re-placed like a taken row (below).

### Settle (S)
A row **in** one of its day's bands stays there:
- it does not move up into working hours that free up;
- it does not move to another day's working hours or preferred window;
- only **its own day's preferred window**, once free, pulls it away.

**Why S is load-bearing.** "After work" alone makes manual tracking churn worse. Several habits queue after work (17:10, 17:50, 18:30); one moving up into hours that briefly free up shifts the others along, and the hours open and close at every poll while un-started task pieces slide. Measured in the committed test (§5).

### A taken row stays on its day (2026-12-07)
A row below the tiers above (after work, before work, or a legacy 00:xx row) whose slot is taken — a meeting lands on it — first tries its own day's preferred window and hours, then its **own day's** bands and before-work time (from 06:00), keeping its key: one calendar update. Only when its day has no room at all does it go to another day (a delete and a create). A row that was in its preferred window or working hours keeps the 2026-12-02 rule: its own day's window and hours first, then other days' windows and hours, then after work.

### What S gives up (accepted by the owner)
- A weekend row stays on the weekend: a no-preference Saturday 10:00 row (Saturday's band starts at 09:00) no longer moves to Monday 09:00 when Monday's hours are free.
- An evening row no longer jumps to another day's preferred time: a Tue 17:10 row stays even when Wednesday's 07:00 window is free.
- A habit can sit at 17:10 on a day whose working hours free up later.

## 2. How it is built

**Work days (core).** `time-windows.ts`:
- `usualStartMinute(workingHours)`: the most common start minute (ties to the earliest; entries with end ≤ start ignored); 09:00 without any, or when it is before 06:00.
- `expandWorkDays(workingHours, usualMinute, zone, now, horizonDays)`: one `WorkDay` per calendar day from today's to the day holding the horizon end — its local midnights (`start`, `end`), its 06:00 `floor`, its working-hours blocks (`work`, merged; 24:00 is the next midnight) and the `usualStart` instant. Wall-clock (`atMinuteOfDay`), so DST days keep their local hours; **not** clipped at now or the horizon end — they describe the day, not the free time in it.

`assemble.ts` builds them from the Settings working hours only and passes them as `ScheduleInput.workDays`.

**Engine.** `ScheduleInput.workDays?: WorkDay[]` is optional; absent means the old whole-day fallback byte for byte (direct engine callers and every existing scheduler test). `items.ts`:
- `afterWork(allowed, workDays, gapMs)` matches each allowed day (the habit's wall-clock midnight day) to its `WorkDay` **by start** — the allowed window's end is clipped at the horizon end, so "the work day starting inside it" missed the last day's (review F4: a weekend habit at Sat 00:00, then 09:00). Per day it builds the bands (after each block) and the before-work part, both from the floor. The bands are placed earliest-fit with `placeItem`; before work with the new `placeItemLatest` (`placement.ts`), earliest day first. A day without a `WorkDay` keeps the whole day as its band (old behaviour).
- Both are computed **day by day**, then cut to the free bound. They are never derived from the bound's own pieces: the interval maths merges adjacent open days into one piece (Thursday 00:00 to Saturday 00:00), and treating that piece as Thursday ran Thursday's band past midnight. That was the fixed-point failure of the prototype (seed 15: an early placement at Fri 00:15, re-judged to Fri 19:55 at the next run with nothing changed). A scheduler test pins it.
- `intoBand` / `keepOrRejudge` (R), the floor in `keepable`, the settle block before the tier loop (S), and the own-day re-place of a taken row after the tier loop.

**The horizon's last day.** It is only partly inside the horizon.
- While it is **closed** (habit-polish: until every habit's last tier before the whole day is inside), nothing changes. The whole-day-only branch of `edgeTierEnd` opens it at the usual start + the habit's length (09:45 for a 45-minute weekend habit), not at 00:00 + length, which landed the occurrence in the sliver already inside (midnight) and kept it there.
- Once it is **open,** its after-work time is still partly outside. A habit placed before work there would move into the evening as the horizon advances, and push lower-priority habits around on the way (review F1: 06:45 → 17:00 → 08:45 → 18:00 within an hour; 223 moves from the last day against 11 on `main`). So on that day the fallback **does not use before work** (`afterWork`: an allowed window ending before its `WorkDay` ends). An occurrence that fits nowhere else waits, exactly like one held back for a closed day: assemble marks it in `edgeHeldBack` (with `tight` only for a closed day), and `computeDesiredSchedule` does not report it missed (`withoutEdgeHeldMisses`, which now also checks that the habit has no occurrence on that open day — then the miss is elsewhere and real). It is placed once its band is inside.

## 3. What happens at deploy

At the first replan, every future habit row whose start lies before its day's bands moves once. The 00:xx rows are no longer kept (never before 06:00): each is re-placed on its own day first — its preferred window or hours if they have room, else after work, else before work from 06:00 — keeping its key: one Google update, no delete, no create. Only a row whose own day has no room at all from 06:00 goes to another day (a delete and a create), or is dropped and reported missed. The next replan writes nothing. Pinned and Started rows are not touched. Pinned by a core test (six seeded midnight rows → six updates, zero deletes, then no writes).

The owner can count the affected rows beforehand:

```sql
SELECT count(*) FROM "ScheduledBlock"
WHERE "habitId" IS NOT NULL AND "pinned" = false AND "startedAt" IS NULL
  AND "startsAt" > now()
  AND (("startsAt" AT TIME ZONE '<user tz>')::time < '06:00');
```

## 4. Known limits

- **Evening stacking.** Several no-preference habits queue after work, each one buffer after the last; with many, the band reaches late evening. Before work is only used when every band is full to midnight.
- **Morning habits** with a booked 07:00 window go to 17:10, not 08:20 ("same rule", owner decision; a side-of-work rule would need a "how early is too early" limit).
- **Weekend rows stay on the weekend,** and **evening and before-work rows stay on their day** (S and R, above): a before-work row is no longer sent to another day's free hours.
- **A day booked from 06:00 to midnight** no longer gets a fallback occurrence at night: it is missed and reported (D3). Measured in §5.
- **Night shifts** (00:00–06:00 + 22:00–24:00): a pushed-out habit goes right after the morning block, one buffer after 06:00 (06:10), where `main` put it at the first free minute (06:00 when a meeting, not a task, ends the block). A shift ending before 06:00 starts its band at 06:00.
- **The horizon's last day:** a habit whose window and hours are booked there is placed only once its after-work time is inside; meanwhile nothing is reported. If the evening is then full, the occurrence waits until the day is no longer the last one (its before-work time is used then) and is reported only if it still fits nowhere.
- **An occurrence that can never fit on the last day is reported a day late.** While the horizon's last day is held back (closed, or open with its after-work time partly outside), its occurrence is not reported missed. If that day turns out to have no room at all, the miss shows only once the day is no longer the last one, a day after a full-horizon view could have known.
- **The 06:00 floor costs missed occurrences on heavily booked calendars** (+9.1 % habit missed minutes in the reviewer's heavier worlds, §5). The owner may soften it; it is kept easy to change (§5).
- **`dayStartMinute`** stays view-only; habit days still start at midnight.
- **Unchanged:** the tight-week reserve (`compute.ts`) still judges "worse" as outside hours/preference; uncapped habits (direct engine callers only) keep earliest-fit.

## 5. Measurements

### Review round (2026-12-07), against `main` 2860302
**Harness.** A scratch polled simulation (not committed) on `core/test/replan-world.ts` `world()` with the counting mirror and the real compute + apply. 144 generated worlds, each run on `main` and on this branch:
- **working hours:** Mon–Fri 09–17 (std), Mon–Fri 08–12 + 13–18 (split), Mon–Fri 00–06 + 22–24 (night), Mon–Fri 14:00–24:00 (late), none, Mon–Sat 07–15 (six);
- **zones:** UTC and Asia/Kolkata from 5 Jan 2026; America/New_York from 6 Mar, Europe/Berlin from 27 Mar, Australia/Sydney and Australia/Lord_Howe (a 30-minute DST shift) from 3 Apr — each with its DST change inside the polled days;
- manual / automatic tracking, buffer 0 / 10, fill short gaps on / off, some habits outranking the tasks or not;
- 60 % of worlds with 1–3 days' working hours booked solid, 50 % with meetings landing (15 % of polls);
- 2–5 tasks (half dated; none without working hours), 1–3 habits (40 % with a 1 h preferred window at 05, 07, 08, 12, 20 or 22 h);
- polled every 10 minutes for 3 days from a random start hour, the 7-day horizon's last day included. Every poll is replanned a second time at the same instant.

Writes after the first plan (create / update / delete); moves of a row in the horizon's last 24 hours; out-and-back moves (a row returning to a start it had before); habit positions written before 06:00 local outside the habit's preferred window and working hours, i.e. placed by the fallback (all positions before 06:00 in brackets); habit missed minutes summed over hourly previews (in brackets: the minutes `main` held as fallback placements before 06:00, which D3 forbids); dated-task shortfall minutes; second-replan writes.

| Group (worlds) | Habit c/u/d main → branch | Task c/u/d main → branch | Last-day moves | Out-and-back | Fallback rows < 06:00 (all) | Habit missed (main's night-fallback min) | Dated shortfall | 2nd replan |
|---|---|---|---|---|---|---|---|---|
| **all (144)** | **676/2,291/61 → 667/1,746/46** | 285/14,324/492 → 282/14,298/489 | 3 → 3 | 417 → 104 | **1,089 (1,629) → 0 (499)** | 318,285 (1,195,485) → 316,455 | equal | **0 → 0** |
| std (24) | 103/348/4 → 103/247/4 | 48/2,311/108 → 47/2,297/107 | 0 → 0 | 53 → 2 | 151 → 0 | 49,155 → 49,695 | equal | 0 → 0 |
| split (21) | 83/421/3 → 82/287/2 | equal | 2 → 2 | 69 → 1 | 164 → 0 | 15,030 → 15,030 | equal | 0 → 0 |
| night (28) | 157/628/10 → 156/441/9 | 93/2,448/138 → 91/2,436/136 | 0 → 0 | 199 → 88 | 108 → 0 | 38,640 → 38,520 | equal | 0 → 0 |
| late 14–24 (16) | 85/263/17 → 82/262/14 | equal | 0 → 0 | 6 → 8 | 140 → 0 | 65,820 → 66,660 | equal | 0 → 0 |
| no hours (23) | 112/155/16 → 115/154/14 | none | 1 → 1 | 1 → 0 | 367 → 0 | 63,795 → 60,855 | none | 0 → 0 |
| six-day (32) | 136/476/11 → 129/355/3 | equal | 0 → 0 | 89 → 5 | 159 → 0 | 85,845 → 85,695 | equal | 0 → 0 |
| manual (66) | 301/1,553/42 → 294/1,015/35 | 194/13,061/368 → 191/13,035/365 | 2 → 2 | 399 → 94 | 472 → 0 | 108,630 → 107,790 | equal | 0 → 0 |
| automatic (78) | 375/738/19 → 373/731/11 | equal | 1 → 1 | 18 → 10 | 617 → 0 | 209,655 → 208,665 | equal | 0 → 0 |
| habits outrank (80) | 373/949/32 → 367/847/23 | 177/8,310/288 → 176/8,296/287 | 3 → 3 | 67 → 9 | 577 → 0 | 123,765 → 123,465 | equal | 0 → 0 |

Each of the six zones, buffer 0 and 10, and fill short gaps on and off: 0 fallback rows before 06:00, dated shortfall equal, 0 second-replan writes; habit updates fall in every one of them.

- **Never before 06:00:** no fallback-placed habit position before 06:00 in 144 worlds (1,089 on `main`). The 499 positions still before 06:00 are in a preferred window (05:00) or in working hours (the night shift), which D3 leaves alone.
- **Dated-task shortfall is identical to `main` in all 144 worlds.**
- **Task writes** differ in 3 worlds, all manual with fill short gaps (−3 creates, −26 updates, −3 deletes in total). Traced on one (Lord Howe, 2026-04-03, a habit outranking the tasks): on `main` the habit moves back into working hours when room appears (Fri 16:05) and a task takes the short gap behind it, re-cutting its other pieces; on the branch the habit stays settled after work (17:00), so the task's pieces are not re-cut. The difference is in where the hours' time goes, not in shortfall.
- **Habit writes:** updates −24 % (2,291 → 1,746), deletes 61 → 46 (standard hours 4 → 4), creates about equal (676 → 667). Out-and-back moves 417 → 104; 84 of the remaining 104 are one manual night-shift world (UTC, buffer 10) that oscillates on `main` too (106 there); not traced further — no fallback position before 06:00 in it.
- **Last day:** 3 → 3 moves of rows in the horizon's last 24 hours. This harness's metric was not shown to detect the F1 bounce (the reviewer measured 11 on `main` and 223 on the first round), so it is no evidence either way. The evidence for F1 is the committed polled test of the reviewer's case (Mon–Fri 09–17 booked, buffer 10, three daily habits, polled for two days: 0 updates, 0 deletes, nothing reported missed), which fails when before work is allowed on the clipped last day.
- **Habit missed minutes** fall overall (318,285 → 316,455). On split hours they are equal. They rise in 5 worlds (four late 14–24, one std; +60 to +720 minutes). `main` places fallback occurrences before 06:00 in almost every world, so that alone does not prove D3 is the cause; the largest one (std, Asia/Kolkata, +720) was traced: `main` ran Wednesday's occurrence at Wed 00:xx, while on the branch Wednesday's evening after work is taken by another habit, so the occurrence is missed — the trade D3 makes. The other four are consistent with D3, not traced.

### Reviewer's independent measurement (2026-12-07)
The re-review ran its own harness, with heavier worlds than the one above. Its numbers, against `main`:
- **Habit missed minutes +9.1 %**, about 93 % of it from the 06:00 floor (D3): occurrences `main` placed at night are now missed and reported. This is the opposite sign of the harness above (−0.6 % overall). The heavier worlds have more days booked from 06:00 to midnight, which is exactly where D3 trades a night placement for a reported miss. Both are honest; the reviewer's is the better guide to a busy calendar.
- **Habit deletes 261 → 329** (+26 %), where the harness above showed 61 → 46. A taken row with no room left on its own day from 06:00 goes to another day (a delete and a create) instead of staying at night on its own day.
- **A mid-run switch** (the branch deployed onto a world planned by `main`): 12 creates, 812 updates, 116 deletes at the first replan, then 0 writes. This is the deploy cost of §3 in the reviewer's worlds: mostly one update per moved row, and deletes for rows whose own day has no room from 06:00.
- **Back-and-forth moves 54 → 14.**
- **Last-day moves 8 → 10** (rows moved in the horizon's last 24 hours): a small rise, not the F1 bounce (223 in the first round).

The floor is one constant: `FALLBACK_FLOOR_MINUTE` (`core/src/time-windows.ts`), carried per day as `WorkDay.floor` and read by the engine only through it (`afterWork`'s `fromFloor` for the bands and before-work part, and its `beforeFloor` in `keepable`, `items.ts`). The same constant also sets D4 (`usualStartMinute`: a usual start before it becomes 09:00), so a change there should say whether D4 follows. A softer rule (an earlier floor, or a floor only when another day has room) changes those places, not the rest of the fallback. Unchanged pending the owner's decision.

### First round (2026-12-06)
32 configurations (automatic / manual × buffer 0 / 10 × UTC / New York DST × tasks first / habits outrank × meetings landing or not) × 8 worlds, Mon–Fri 09–17, polled for 3 days: habit updates 4,888 → 2,716, habit positions before 06:00 698 → 3, dated shortfall and task writes equal. Those 3 were the before-work rule placing at 04:15 and 05:00 when the morning was booked up to the slot's end — which D3 now forbids.

Re-measured after the fixed-point fix (§1, Re-judge: before-work rows stay on their day): only habit creates and deletes moved (670 → 667, 49 → 46); every other number is as shown.

**Committed checks.** The polled zero-churn test (24 worlds, every poll replanned twice at the same instant) writes nothing on the second run; a scheduler test pins the before-work fixed point (a taken Tue 17:10 row → Tue 08:20 → stays). The settle test: 149 habit updates with S, 547 with S switched off (bound 300; re-measured after the review round, unchanged). The F1 polled test: no move of a last-day occurrence. The fixed-point failure of the prototype (1 poll in about 52,000) is the seed-15 case of §2, fixed and pinned.

**Limits.** Scratch harness, one world per seed; compare across columns only. No categories in the generated worlds (the assemble test covers category windows not moving "after work").

## 6. Tests

**New**
- `scheduler/test/after-work-fallback.test.ts`:
  - `placeItemLatest` (latest slot, grid down, exact fit, deadline, window order, buffer);
  - fresh placement (no work days = old rule; weekday after work, weekend 09:00; buffer 0; buffer never in hours; today after and before work; preferred-time habits; stacking; a day without a work day; uncapped habits);
  - re-judge (00:30 → 17:10 same key; a full evening → 08:20 the same day, never kept before 06:00; a 06:30 row is kept; an 08:20 row moves after work once there is room; weekend-only 00:00 → 09:00; the seed-15 day-by-day case; an early row is a fixed point);
  - settle (hours free up, own preferred window pulls, other day's window does not, Saturday stays Saturday, slot taken → own day's hours first);
  - 2026-12-07: the lunch gap first, a too-short lunch gap, between a morning and an evening block, the night shift (06:10 / 06:00), hours ending before 06:00, 14:00–24:00 (13:20), only 05:00–05:30 free → missed, a preferred window before 06:00 still used, the clipped last day (no before work), a weekend last day clipped before its usual start (nothing at 00:00), a taken evening row stays on its day with its key; sent before work on its own day it stays there at the next run (the fixed point); it goes to another day only when its own has no room from 06:00.
- `scheduler/test/habit-stay-on-day-spans.test.ts`: every layout of `habit-stay-on-day.test.ts` again with work days. The original file is unchanged and keeps pinning the path without them. Five layouts differ on purpose: the midnight row kept "when no day is better" → `09T17:00` (R); the Saturday 10:00 row stays `12T10:00` instead of moving to Monday (S); the weekend-only re-place → `13T09:00`, not 00:00; the two A4 layouts (a meeting takes the Monday 21:00 after-work slot) → Monday 20:05 with the same key, not Tuesday's preferred window or hours (a taken row stays on its day).
- `core/test/after-work-fallback.test.ts`: the work days assemble builds (working hours only — categories ignored —, weekend usual start, 06:00 floor); hours 09–17 and a 19–21 category window both booked → 17:10; deploy (midnight rows move once with one update each, then no writes); New York across the 8 March 2026 DST change; before work is the LATEST slot (08:20, not 06:00); a legacy 00:30 row on a day with nothing free from 06:00 is dropped and reported missed; the night shift (06:10 weekdays, 09:00 weekend); the horizon's last day polled for two days (no move, nothing missed); the open last day already holding the occurrence: another day's miss (Tuesday booked) is reported, not held back; on an open last day the held-back habit is not `tight` (the tight-week reserve is for a closed day only); a weekend habit with a booked 06:00 window at Saturday 07:30 (next Saturday created once at 09:00); polled generated worlds where every poll is replanned twice and must write nothing; the settle bound.
- `core/test/time-windows.test.ts`: `usualStartMinute` (including the 06:00 rule), `expandWorkDays` (unclipped, weekend days, separate and merged blocks, 24:00, New York DST).

**Changed on purpose (pre-existing tests)**
- `core/test/apply.test.ts` "freezes a preference-less habit block once its start has passed": the fixture planned at 08:00 with the day booked to get an occurrence at "now"; it now plans at 18:00, inside the after-work band. Same intent.
- `core/test/habit-horizon-edge.test.ts`: the whole-day-only edge day opens at 09:45, not 00:45 (two assemble tests); the 30-day poll's weekend habit `W` lands at 09:00, not 00:00, and no habit has a midnight row (four configs).
- Changed in the review round, in tests added by the first round (`ba29909`):
  - `scheduler/test/after-work-fallback.test.ts` "…and stays put when that band has no room": a 00:30 row with its evening full was kept at 00:30; it now moves to 08:20 the same day, same key (never kept before 06:00);
  - `scheduler/test/habit-stay-on-day-spans.test.ts`: now with work days; the two A4 layouts flip (Monday 20:05, not Tuesday);
  - `core/test/after-work-fallback.test.ts` "assemble: day spans" → "assemble: work days" (new shape; a category window no longer counts);
  - `core/test/time-windows.test.ts`: the `expandDaySpans` tests are replaced by `expandWorkDays` tests.
- No other pre-existing assertion changed.

**Mutants** (each fails at least one test): S off (settle bound, settle tests); R off (the 08:20-row re-judge test); bands from the working-hours start (fresh-placement tests, DST test); bands from the bound's merged pieces (seed-15 test, polled fixed-point test); edge anchor at 00:00 (edge tests, 30-day poll); before work on the clipped last day (scheduler last-day tests, both core last-day tests); earliest instead of latest before work (three scheduler tests and the core 08:20 test); no 06:00 floor (three scheduler tests, the core legacy-row test); a taken row not tried on its own day first (six scheduler tests); after the last block only (three scheduler tests, the core night-shift test); the open last day not held (the core last-day polled test); the open-last-day occurrence check in `withoutEdgeHeldMisses` removed (the core open-last-day miss test); `edgeClosed &&` removed from `tight` (the core open-last-day tight test); a before-work row deferred to other days (the scheduler fixed-point test); category windows in the work days (the assemble work-days test).
