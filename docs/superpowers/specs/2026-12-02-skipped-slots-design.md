# Skipped slots: Undo "not here" later — design

**Status:** built on `feat/skipped-slots` (base `4b51073`). Owner pick (2026-12-01): Undo beyond the 8-second toast. It is a follow-up to `2026-12-01-not-here-design.md`.

There is no database change: `NotHereSlot` already holds the task or habit, the range, `createdAt` and `engineKey`.

## Server

**`GET /schedule/not-here`** returns the user's markers whose slot has not passed yet (`endsAt > now`), soonest first:

```json
[{ "id": "...", "taskId": "t1" | null, "habitId": "h1" | null, "title": "Write spec",
   "startsAt": "...", "endsAt": "...", "createdAt": "..." }]
```

- `title` is the task's or habit's current title; a marker whose owner is gone is left out.
- Planning keeps reading markers that ended under a day ago (a habit marker skips its whole day). The list shows only slots still ahead, because once a slot has passed, undoing it would only change "later that day" for a habit. The list and planning therefore differ for at most a day, deliberately.
- **Route ordering:** a static path under `/schedule`, next to the Undo route `DELETE /schedule/not-here/:id`. There is no `GET /schedule/:id`, so nothing shadows it. No Vite or Caddy change is needed (the `/schedule` prefix is already proxied).

**Events:** no new resource. × answers `data.changed [schedule, tasks]` and Undo answers `data.changed [schedule]`; the replan emits `schedule.updated`. The web's list query lives under the schedule root (`['schedule', 'notHere']`), so the existing 1:1 mapping refreshes it. It is cached as `{ slots }`, defensively: a bare array would not be changed today (`writeBlockRow` adds rows only where `scheduleListCovers` holds, false for this key, and the optimistic block writes match by block id, which no live marker shares), but the schedule root's cache walkers treat every array as a block list.

**MCP:** nothing.

## Web: where the list lives

- **Place:** a small disclosure button **"Skipped (n)"** directly under the planner's summary row (the Unscheduled card and Next-up). It is rendered only when n > 0; with nothing skipped there is no row at all.
- **Why there:**
  - It sits next to the other "what the plan did with your time" summary.
  - It does not widen the grid or the side panel, and it works the same on the phone layout.
  - It stays out of the Unscheduled card, which is a live region (every change in it is announced).
- **Opening it** shows a plain list, a disclosure rather than a floating popover: `aria-expanded`, and `aria-controls` only while open (it would point at nothing when closed), Tab order as written, no focus trap needed.
- **Each entry:**
  - the task or habit name;
  - the skipped day and time in `settings.timezone` ("Mon, Jan 5 · 9:00 AM – 10:00 AM"; a slot across midnight names the end's day too: "Mon, Jan 5 · 11:30 PM – Tue, Jan 6 · 12:30 AM");
  - an **Undo** button, with an accessible name that includes the name and the time.
- **Above the list:** "Undo puts it back in the plan — it may land in the same slot if that time is still free."
- **After Undo:**
  - success: the entry disappears (optimistic, then the refetch) and a short toast says "Put back in the plan"; focus moves to the "Skipped (n)" button while entries remain; with none left the row goes and focus moves to the planner grid;
  - failure: the warning toast "Couldn't put it back in the plan." (as for the toast's Undo), and the entry comes back. The list is refetched on failure too (the toast's own Undo shares this refetch).
  - 404 (no marker left: already undone from the toast or another tab, or the slot passed) counts as done: the entry stays gone, no warning, just the refetch. Only other failures (a server error, no answer) warn and bring the entry back. Two Undos in a row each hear their own answer.
- **Closing:** the list starts closed again after it has emptied for good (not while an Undo is only pending).
- **When a slot passes** while the page is open, its entry is hidden (filtered by the clock on render, with a re-render at the next end). The server stops listing it at the next refetch.
- **The 8-second toast stays.** Two quick × presses: both are now undoable from the list, which closes that known limit.

## Not in scope

- An "undo all" button.
- A separate page.
- Editing a skipped slot.
