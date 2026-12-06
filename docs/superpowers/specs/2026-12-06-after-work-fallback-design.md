# After-work habit fallback — design (as built)

**Status:** built on `fix/midnight-fallback` (from `main` 2860302). Owner decisions of 2026-12-06, final.

**Scope:** `packages/scheduler` (`types.ts`, `schedule.ts`, `placement.ts`, `items.ts`) and `packages/core` (`time-windows.ts`, `assemble.ts`, `habit-expansion.ts`), plus tests. No db, google, server or web change.

**The ticket.** "The whole-day fallback should avoid 00:00." When a habit fit neither its preferred window nor working hours, it went to the earliest free minute of the earliest open day. On every day but today that is midnight. Two effects:
1. habit rows at 00:00;
2. in manual tracking, a habit without a preferred window flipped between midnight and working hours as un-started task pieces slid forward with every poll.

## 1. The rule

When a habit fits neither its preferred window nor the schedulable hours (working hours ∪ category windows) on a day:
- it goes **right after that day's working hours**, one task buffer after they end, at the first free 5-minute mark;
- if the evening is full up to midnight, it goes **just before the working day**, as late as possible (one buffer before it starts, start moved down to the 5-minute grid when it still fits, else the exact fit);
- on a day **without working hours** (a weekend), it goes from the **usual start of the working day**: the most common start among the working-hours entries, ties to the earliest, 09:00 for a user with none at all. Nothing before that time is used on such a day unless everything after it is full;
- a habit **with** a preferred time follows the same rule once its window and the hours are booked.

Across days nothing changes: the earliest day with room wins, as before. Today is clipped at "now" as always, so after work it is the next 5-minute mark (as before); before work with the day booked it is now 17:10, not "now".

Because the after-work band starts one buffer after the working day, a habit's own buffer never reaches into working hours. Task time is not taken by construction.

Engine slot ranks: 1 preferred window, 2 schedulable hours, **3 after work** (the band), **4 before it** (early).

### Re-judge (R)
A row before its day's band (rank 4: a row left at 00:xx by the old rule, or one placed early while every evening was full) moves into **its own day's** band once that band has room. Same day, same occurrence key: one calendar update, never a delete and a create. It applies where a row used to be kept as is: the "whole day only" keep (a weekend-only habit) and the deferred keep ("no day offers better").

### Settle (S)
A row **in** its day's after-work band stays there:
- it does not move up into working hours that free up;
- it does not move to another day's working hours or preferred window;
- only **its own day's preferred window**, once free, pulls it away.

A row whose slot is taken (a meeting lands on it) is not settled: it is placed afresh, exactly like a new occurrence (its own day's preferred window and hours first, then other days, then after work).

**Why S is load-bearing.** "After work" alone makes manual tracking churn worse. Several habits queue after work (17:10, 17:50, 18:30); one moving up into hours that briefly free up shifts the others along, and the hours open and close at every poll while un-started task pieces slide. Measured in the committed test (§5): 149 habit updates with S, 547 without it.

### What S gives up (accepted by the owner)
- A weekend row stays on the weekend: a no-preference Saturday 10:00 row (Saturday's band starts at 09:00) no longer moves to Monday 09:00 when Monday's hours are free.
- An evening row no longer jumps to another day's preferred time: a Tue 17:10 row stays even when Wednesday's 07:00 window is free.
- A habit can sit at 17:10 on a day whose working hours free up later.

## 2. How it is built

**Day spans (core).** `time-windows.ts`:
- `usualStartMinute(workingHours)`: the most common start minute (ties to the earliest; entries with end ≤ start ignored), else 09:00.
- `expandDaySpans(entries, usualMinute, zone, now, horizonDays)`: one interval per calendar day from today's to the day holding the horizon end, from the day's first entry start to its last entry end (a split shift 08–12 + 13–18 gives 08:00–18:00), or a zero-length interval at the usual start on a day without any. Wall-clock (`atMinuteOfDay`), so DST days keep their local hours; **not** clipped at now or the horizon end — the spans describe the day, not the free time in it.

`assemble.ts` builds them from working hours ∪ category windows (the usual start from working hours only) and passes them as `ScheduleInput.daySpans`.

**Engine.** `ScheduleInput.daySpans?: Interval[]` is optional; absent means the old whole-day fallback byte for byte (direct engine callers and every existing scheduler test). `items.ts`:
- `afterWork(allowed, daySpans, gapMs)` builds, per allowed day (the habit's wall-clock midnight day): the band `[span end + buffer, next midnight)` (from the usual start on a zero-length span; the whole day when no span is given for it) and the early part `[midnight, span start − buffer)`. The band is placed earliest-fit with `placeItem`; the early part with the new `placeItemLatest` (`placement.ts`), earliest day first.
- Both are computed **day by day**, then cut to the free bound. They are never derived from the bound's own pieces: the interval maths merges adjacent open days into one piece (Thursday 00:00 to Saturday 00:00), and treating that piece as Thursday ran Thursday's band past midnight. That was the fixed-point failure of the prototype (seed 15: an early placement at Fri 00:15, re-judged to Fri 19:55 at the next run with nothing changed). A scheduler test pins it.
- `intoBand` / `keepOrRejudge` (R) and the settle block before the tier loop (S).

**Horizon edge day.** The partial last day of the horizon used to open for a whole-day-only habit at 00:00 + its length, so its occurrence landed in the sliver already inside (midnight) and stayed there. `edgeTierEnd` now opens it at the usual start + length (09:45 for a 45-minute weekend habit). Habits with a preferred window or hours on that day are unchanged.

## 3. What happens at deploy

At the first replan, every future habit row whose start lies before its day's band (the 00:xx rows, on weekdays and weekends) moves once. In the usual case it moves onto the same day: one Google update each, no delete, no create. A row whose day has a better tier with room (its preferred window or working hours) is placed there instead, and a row whose day is full above the band may still go to another day's window or hours first, as before 2026-12-06 (a delete and a create; the design simulation saw 17 updates for 19 such rows in its busiest configuration). The next replan writes nothing. Pinned and Started rows are not touched. Pinned by a core test (six seeded midnight rows → six updates, zero deletes, then no writes).

The owner can count the affected rows beforehand:

```sql
SELECT count(*) FROM "ScheduledBlock"
WHERE "habitId" IS NOT NULL AND "pinned" = false AND "startedAt" IS NULL
  AND "startsAt" > now()
  AND (("startsAt" AT TIME ZONE '<user tz>')::time < '06:00');
```

## 4. Known limits

- **Evening stacking.** Several no-preference habits queue after work, each one buffer after the last; with many, the band reaches late evening. The early part is only used when the evening is full to midnight.
- **Morning habits** with a booked 07:00 window go to 17:10, not 08:20 ("same rule", owner decision; a side-of-work rule would need a "how early is too early" limit).
- **Weekend rows stay on the weekend** and **evening rows stay on their day** (S, above).
- **`dayStartMinute`** stays view-only; habit days still start at midnight.
- **Edge day, weekday:** a habit whose preference and hours are both booked on the horizon's last weekday can be placed early while that day's evening is still outside the horizon, then move once (R) when it comes inside. One update, rare.
- **Unchanged:** the tight-week reserve (`compute.ts`) still judges "worse" as outside hours/preference; uncapped habits (direct engine callers only) keep earliest-fit.

## 5. Measurements

**Harness.** A scratch polled simulation (not committed) on `core/test/replan-world.ts` `world()` with the counting mirror and the real compute + apply, run once against `main` 2860302 and once against this branch:
- 32 configurations: automatic / manual tracking × buffer 0 / 10 min × UTC from Mon 5 Jan 2026 / America/New_York from Fri 6 Mar 2026 (the DST change on 8 March inside the horizon) × tasks first / some habits outranking the tasks (priority 1 vs tasks at 2–3) × with or without meetings landing (15 % of polls, 1 h–4 days ahead);
- 8 generated worlds each: 3–6 tasks (2–7 h, half dated), 1–3 habits (daily or 5 a week, every day or weekdays, 40 % with a 1 h preferred window at 07, 08, 12, 20 or 22 h), Mon–Fri 09:00–17:00;
- polled every 10 minutes for 3 days.

Calendar writes after the first plan (create / update / delete), habit positions written before 06:00 local, habit rows still before 06:00 at the end, dated-task unscheduled minutes (summed over hourly previews, and the number of previews with any), and habit missed minutes:

| Group (configs) | Habit writes main → new | Task writes | Habit rows before 06:00 written | Still there at end | Dated-task shortfall | Habit missed |
|---|---|---|---|---|---|---|
| automatic, tasks first (8) | 280/505/0 → 280/456/1 | equal | 165 → 2 | 97 → 0 | equal | 238,080 → 238,620 |
| automatic, habits outrank (8) | 256/278/0 → 256/288/0 | equal | 76 → 0 | 67 → 0 | equal | 152,640 → 152,400 |
| manual, tasks first (8) | 411/2,490/67 → 397/1,273/53 | equal | 310 → 0 | 119 → 0 | equal | 179,220 → 179,040 |
| manual, habits outrank (8) | 373/1,615/5 → 373/699/6 | equal | 147 → 1 | 77 → 0 | equal | 119,040 → 119,220 |
| buffer 0 (16) | 655/2,532/31 → 650/1,332/27 | equal | 309 → 1 | 173 → 0 | equal | 344,400 → 344,460 |
| buffer 10 (16) | 665/2,356/41 → 656/1,384/33 | equal | 389 → 2 | 187 → 0 | equal | 344,580 → 344,820 |
| UTC (16) | 822/2,818/54 → 814/1,509/47 | equal | 299 → 0 | 186 → 0 | equal | 317,700 → 318,240 |
| New York, DST (16) | 498/2,070/18 → 492/1,207/13 | equal | 399 → 3 | 174 → 0 | equal | 371,280 → 371,040 |
| **all (32)** | **1,320/4,888/72 → 1,306/2,716/60** | **equal** | **698 → 3** | **360 → 0** | **equal** | **688,980 → 689,280** |

- **Midnight is gone:** 3 habit positions before 06:00 in all 32 configurations, against 698; none left at the end. All three were traced (New York, seed 3, Monday 9 March): Monday's evening was booked to midnight by landed meetings and another habit, the working hours were full, and the morning was booked up to 05:15 / 05:45, so the latest free slot before work was 04:15–05:15 (twice, buffer 0 and 10) and 05:00–05:45. That is the rule working as designed (§4, evening stacking).
- **Dated-task shortfall is identical to `main` in every one of the 32 configurations**, including those where habits outrank the tasks, at buffer 0 and 10, and across the DST change. Task writes are identical too. That is by construction: tasks use working hours, and the after-work band starts one buffer after them.
- **Habit updates fall 44 % overall** (4,888 → 2,716): manual −49 % (tasks first) and −57 % (habits outrank); automatic with tasks first −10 %. Automatic with habits outranking rises slightly, 278 → 288 (+4 %; two configurations go from 0 to 2). Habit creates and deletes fall a little.
- **Habit missed minutes** are essentially unchanged: +0.04 % overall (688,980 → 689,280); per group between −0.16 % (automatic, habits outrank) and +0.23 % (automatic, tasks first). The rule changes where a habit goes, not whether it fits.

**Committed checks.** The polled zero-churn test (24 worlds, every poll replanned twice at the same instant) writes nothing on the second run. The settle test: 149 habit updates with S, 547 with S switched off (bound 300). The fixed-point failure of the prototype (1 poll in about 52,000) is the seed-15 case of §2, fixed and pinned.

**Limits.** Scratch harness, 8 worlds per configuration; compare across columns only. No categories in the generated worlds (the assemble test covers category windows in the spans).

## 6. Tests

**New**
- `scheduler/test/after-work-fallback.test.ts`: `placeItemLatest` (latest slot, grid down, exact fit, deadline, window order, buffer); fresh placement (no spans = old rule; weekday after work, weekend 09:00; buffer 0; buffer never in hours; today after and before work; preferred-time habits; stacking; a day without a span; uncapped habits); re-judge (00:30 → 17:10 same key; no hop when the band is full; weekend-only 00:00 → 09:00; the seed-15 day-by-day case; an early row is a fixed point); settle (hours free up, own preferred window pulls, other day's window does not, Saturday stays Saturday, slot taken → placed afresh).
- `scheduler/test/habit-stay-on-day-spans.test.ts`: every layout of `habit-stay-on-day.test.ts` again with day spans. The original file is unchanged and keeps pinning the no-spans path. Three layouts differ on purpose: the midnight row kept "when no day is better" → `09T17:00` (R); the Saturday 10:00 row stays `12T10:00` instead of moving to Monday (S); the weekend-only re-place → `13T09:00`, not 00:00.
- `core/test/after-work-fallback.test.ts`: the day spans assemble builds (categories, weekend at the usual start); deploy (midnight rows move once with one update each, then no writes); New York across the 8 March 2026 DST change (weekend 09:00 local, weekdays 17:10 local, both sides); polled generated worlds — automatic and manual, buffer 0 and 10, UTC, New York and Berlin across their DST changes, habits outranking tasks or not — where every poll is replanned a second time at the same instant and must write nothing; the settle bound.
- `core/test/time-windows.test.ts`: `usualStartMinute`, `expandDaySpans` (unclipped, weekend spans, split shift, New York DST).

**Changed on purpose**
- `core/test/apply.test.ts` "freezes a preference-less habit block once its start has passed": the fixture planned at 08:00 with the day booked to get an occurrence at "now"; it now plans at 18:00, inside the after-work band. Same intent.
- `core/test/habit-horizon-edge.test.ts`: the whole-day-only edge day opens at 09:45, not 00:45 (two assemble tests); the 30-day poll's weekend habit `W` lands at 09:00, not 00:00, and no habit has a midnight row (four configs).

**Mutants** (each fails at least one test): S off (settle bound), R off (re-judge tests, deploy test), band from the hours start (fresh-placement tests, DST test), bands from the bound's merged pieces (seed-15 test, polled fixed-point test), edge anchor at 00:00 (edge tests, 30-day poll).
