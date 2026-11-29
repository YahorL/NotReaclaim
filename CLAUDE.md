# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Working principles

1. **Ask, don't assume.** If something is unclear, ask before writing a single line. Never make silent assumptions about intent, architecture, or requirements. When running unattended, pick the most reasonable interpretation, proceed, and record the assumption rather than blocking.
2. **Match the solution to the problem.** Simplest solution for simple problems, better solutions for harder problems. Don't over-engineer or add flexibility that isn't needed yet.
3. **Stay in your lane, but speak up.** Don't touch unrelated code — but do surface bad code or design smells you discover so we can address them as a separate issue.
4. **Flag uncertainty explicitly.** If you're unsure, see #1. Where it makes sense, run a small, localised, low-risk experiment and bring the hypothesis and results back to discuss. Confidence without certainty causes more damage than admitting a gap.
5. **Suggest better ways.** Don't hesitate to propose a better approach — especially one with long-lasting impact over a tactical fix.

## Orchestration model

The main session runs on Fable and is used **only to orchestrate**: understand the request, plan, dispatch, and review results. Do all actual work — code exploration, implementation, tests, reviews — through subagents run on Opus (Agent tool with `model: "opus"`). Don't edit code or run long investigations directly in the main session; keep it as the coordinator. Subagent prompts must forbid branch-switching git commands (a review subagent once derailed onto `main` with `git checkout`).

## What this is

NotReclaim — a self-hosted Reclaim.ai-style auto-scheduler. Tasks/habits are auto-placed into free calendar time around fixed events and working hours; optionally two-way synced with Google Calendar. npm-workspaces monorepo, ESM throughout, strict TypeScript.

## Commands

```sh
npm run build                     # prisma generate, then every workspace in dependency order (works from a clean tree)
npm run typecheck                 # tsc over src+test of db, core, google, server (scheduler has none; web's build type-checks web)
npm test                          # all workspace test suites (vitest)
npm test -w @notreclaim/web       # one package
npm test -w @notreclaim/web -- src/app/pages/Planner.test.tsx   # one file
npm run test:watch -w @notreclaim/core                          # watch mode
```

- `typecheck` and the tests import other packages' built `dist/`, so run `npm run build` first.
- Web tests must run with `TZ=UTC` (the `test` script already sets it — don't bypass it).
- `@notreclaim/db` tests are integration tests against a real Postgres: copy `packages/db/.env.test.example` → `.env.test` and point `TEST_DATABASE_URL` at a local database. Everything else mocks the repo layer and needs no DB.
- Prisma (run from `packages/db/`, reads `packages/db/.env`): `npm run prisma:migrate` (dev, creates migration), `npm run prisma:deploy` (apply), `npm run prisma:generate`.

### Running the app locally

```sh
npm run dev -w @notreclaim/web    # Vite on :5173, proxies API routes + /ws to :3000
# API (no dev script — build first, then run dist with env from .env.run):
npm run build
set -a && . ./.env.run && set +a && node packages/server/dist/server.js
node --env-file=.env.run seed-dev.mjs   # prints a demo-user AUTHURL to log in without Google
npm run admin -w @notreclaim/server -- create-user --email x@y.z [--admin] [--timezone <IANA>]   # asks for the password (min 10 chars; or pipe it on stdin); --google-only for no password
npm run admin -w @notreclaim/server -- delete-user --email x@y.z   # also set-password, create-invite; runs from server dist/ (build first)
```

After changing backend code, rebuild and restart the server (it runs from `dist/`). Restart Vite before browser-verifying frontend changes — stale Vite state has caused false "bug not fixed" reports. Note the Vite proxy maps by path prefix (`/tasks`, `/schedule`, `/settings`, …), so a full-page load of an app route like `/settings` in dev hits the API proxy — navigate client-side from `/`. Under `/auth` it proxies only `/auth/google` and `/auth/login`, `/auth/register`, `/auth/set-password`, `/auth/email` (`/auth/callback` is a client route). A new top-level API path goes in both `packages/web/vite.config.ts` and `docker/Caddyfile` (each cross-referenced with `packages/server/src/app.ts`).

## Architecture

Dependency chain: `scheduler` ← `db` ← `core` ← `google` ← `server`; `web` talks to `server` over HTTP + WebSocket. Packages import each other's built `dist/` via workspace symlinks, so cross-package changes need a rebuild of the dependency.

- **`packages/scheduler`** — pure scheduling engine, zero dependencies. Interval math (`intervals.ts`), chunk placement (`placement.ts`; `placeTaskPieces` is the opt-in fill-short-gaps path), priority-ordered task/habit scheduling (`schedule.ts`). Operates on plain ms-epoch numbers.
- **`packages/db`** — Prisma schema/migrations, factory-function repositories (`createTaskRepository(prisma)` etc.), and `mappers.ts` converting DB rows → engine types. Domain models: User, Settings (working hours, timezone, horizon, buffers, `requireStartToTrack` + `requireStartSince` — when manual tracking was switched on, server bookkeeping that keeps earlier automatic history — and `fillShortGaps` — shorten task pieces into short gaps), Task (+Subtask, sortOrder, optional `dueBy`, status pending|scheduled|completed|archived|backlog), Habit, Category, ScheduledBlock (`pinned` flag, `engineKey`, `startedAt`, Google ids), CalendarEvent (`source` google|app, `kind` event|blocked), CalendarSyncState, InviteCode, PendingGoogleDelete (a Google event whose row is gone but whose delete is unconfirmed).
- **`packages/core`** — glue between db and scheduler. `assembleScheduleInput` reads repos and builds engine input: expands working hours per timezone (`time-windows.ts`, luxon), expands habits, subtracts spent time (`computeSpentMs` = Σ finished blocks; a task is held while one of its Started blocks runs or lies ahead — the engine then gets no more than its pieces already planned ahead — and its rest is planned again once that block is over; the server's `block-end-wake.ts` re-plans the user when such a block ends). Habits keep the task buffer once begun (`habit-running:`/`habit-tail:` busy time) and do not use the horizon's partial last day until every habit's last tier before the whole day — the later of its preferred window and that day's working hours ∪ category windows — is fully inside it (a whole-day-only habit: until one occurrence fits); tasks keep off that day meanwhile unless a dated one would come up short (`habit-expansion.ts` `edgeTierEnd`, `compute.ts` `withDatedEdgeFallback`). An undated task's engine deadline is the horizon end, but it sorts last at equal priority and order (`FlexibleTask.undated`). A habit's week counts every occurrence that already happened (`currentWeekStart`, user's zone). `computeDesiredSchedule` runs the engine; `applyDesiredSchedule`/`planLocally` diff desired vs stored blocks by `engineKey` and persist in three phases — stale rows swept, then kept rows moved (mirrored moves in dependency order, a blocked one deferred as `updateDeferred`), then new blocks saved app first (the row before its Google event; `createDeferred` over a range a refused or `held` row still holds). An invalid stored `settings.timezone` is planned as UTC (`timezoneFallbackFrom` on the assembled input). Start/Stop time snapping is `block-timer.ts` (`startBlockPatch`, `stopBlockEndMs`); the manual-mode discard rule is `isDiscardableUnstarted` (`spent.ts`). Pure modules take `now` as a parameter (DI) — no `Date.now()` inside.
- **`packages/google`** — OAuth client, refresh-token encryption at rest (`ENCRYPTION_KEY`), inbound primary-calendar sync (`sync.ts`, poll path only), outbound writeback of blocks (event ids derived from the owning row, `event-ids.ts`, so a repeated insert answers 409 and `insert-or-adopt.ts` takes the existing event over), and `reconcile` = drift detection on the Auto-scheduled calendar (`detect-drift.ts`) + plan + mirror writeback — it does not run the inbound sync. Every Google request times out after 15 s (`GoogleTimeoutError`; a request that never reached Google is a `GoogleNetworkError`). When Google cannot be used (`isGoogleUnusable`: no answer, a failed token refresh or broken grant, 401/429/5xx/usage limit) `reconcile` plans WITHOUT it instead of failing (`googleDeferred`): rows Google already shows are held in place (`core/src/hold.ts`) and the rest is planned around them; the first healthy cycle catches up with no stored state. Online, `planAndApply` (`core/src/plan-and-apply.ts`) re-plans around rows whose move Google refused. A deleted NotReclaim calendar is recovered: the rows' Google ids are cleared and a new calendar is created (`reconcile.ts` `forgetLostCalendar`). See `docs/superpowers/specs/2026-11-29-google-unreachable-design.md`.
- **`packages/server`** — Fastify + `@fastify/jwt` + WebSocket. Route modules per resource (`task-routes.ts`, `schedule-routes.ts`, …), zod schemas in `schemas.ts`; `/settings` has `PUT` (whole row) and `PATCH` (only the fields sent). Auth: email+password (argon2) and/or linkable Google OAuth; `REGISTRATION_MODE=closed|invite|open`. Admin CLI: `scripts/admin.mjs` over `dist/admin-cli.js` (logic in `src/admin-cli.ts`). Task/subtask/block logic shared by the routes and the MCP connector lives in `services/*`; the remote MCP connector (`src/mcp/`, OAuth via Google sign-in, tools in `mcp/tools/`) calls those services and replans through `afterMutation`. Read-modify-write sections and every replan's compute + apply run under a per-user in-process lock (`user-lock.ts`); no Google call runs under it.
  - **Replan flow is the heart of the app**: mutation routes call `afterMutation` (`app.ts`), which fires `replanAfterMutation` without awaiting it → `AppDeps.replan` = `withBlockEndWake(makeReplan(...))` (`block-end-wake.ts` around `replan-router.ts`: Google `reconcile` if connected — or `planDeferred` while the user is backed off after Google could not be used (`google-reachability.ts`, ~2 min, in memory) — else `planLocally`), serialised per user with one coalesced follow-up run (`replan-queue.ts` `serialisePerUser`) → event bus emits `schedule.updated` → pushed to clients over `/ws`. `POST /schedule/replan` awaits it instead (a plan made without Google answers 200 with `googleDeferred: true`; only a replan that still fails with a Google error → 502); `DELETE /schedule/:id` (except for a past task block, which it removes from the record; a running Started block is refused) and subtask routes do not replan.
  - Each write also announces what it changed, independent of the replan: `data.changed` with a resources list (`events.ts` `dataChanged`) from habit, category, settings, calendar-event and block routes, Google linking and the writes inside `GET /schedule` / `GET /tasks`; task and subtask routes emit `task.changed` instead.
  - The poller (`poller.ts` `startPoller`, every `POLL_INTERVAL_MS`) runs inbound sync then the same `replan` for each Google-connected user whose grant is not broken; the sync is the probe (one that works lifts the back-off, one that fails because Google is unusable starts it) and a failed sync no longer stops the replan. Becoming unreachable and answering again are logged once each and announced as `google.status { unreachable }`; `GET /auth/google/status` reports `unreachableSince` (the web's quiet note). Deleting a task or habit removes the Google events of its blocks that end after now, after the lock and best effort (`owner-delete.ts`, `google-delete-loop.ts`); past events stay. Best-effort Google write-back of app events and removed blocks is `google-writeback.ts` (`mirrorNewAppEvent`, `mirrorAppEventEdit`, `removeMirroredEvent`); a removed row's event that Google did not confirm gone is recorded AFTER the row delete as a durable pending delete (`pending-deletes.ts`, never before: a crash in between must not target a live row's event), drained by reconcile's healthy cycles (≤ 25/cycle, 30 days, ≤ 1,000/user) and skipped by the inbound sync meanwhile; the manual-mode sweep of un-started past blocks that `GET /schedule` runs is `manual-sweep.ts`.
- **`packages/web`** — React 18 + Vite + Tailwind v3 + TanStack Query. `src/api/` (client, query hooks; `baseUrl.ts` points HTTP + WS at `VITE_API_URL`; `queries.ts` defers schedule/calendar-event refetches while a planner write is pending), `src/app/pages/` (Planner, Priorities, Habits, Stats, Settings, Buffers, Hours — Settings and Buffers save only their own fields with `PATCH /settings`, or `PUT` before a settings row exists), `src/app/planner/` (the interactive week grid: `weekModel.ts` zone-aware day/geometry math, `WeekGrid`, `InteractiveBlock` drag/resize, `overlapLayout.ts` side-by-side lanes, `CreatePopover`, `PlannerTaskPanel`), `src/realtime/` WS invalidation (`data.changed` resources map 1:1 to query roots; a reconnect refetches every root, at most once per 15 s). All times render in `settings.timezone` (luxon, via `src/app/settings/useTimezone.ts`), not the browser zone.

Design specs for every feature/review round live in `docs/superpowers/specs/`; deployment runbooks (Docker Compose, Tailscale Serve, Google OAuth, pull-based auto-deploy) in `docs/deploy/`.

## Conventions

- Backend packages use explicit `.js` extensions on relative imports (ESM). `packages/web` imports are extensionless and never `import React` (automatic JSX runtime; named hook imports are fine).
- Tailwind v3: literal utility class strings only (JIT can't see computed names).
- Repositories are factory functions over a shared `prisma` instance; server/core code depends on narrow repo interfaces (`Pick<...>`) for testability.
- Frontend drag-and-drop: **list / cross-container DnD uses dnd-kit** (`@dnd-kit/core` + `@dnd-kit/sortable`; shared sensors and collision strategy in `packages/web/src/app/dnd/sensors.ts` — `MouseSensor` 4px + `TouchSensor` 250ms/8px + `KeyboardSensor`). **Continuous geometric drag (planner blocks) uses raw pointer events** (`InteractiveBlock`). Drop decisions live in pure modules (`boardDnd.ts`, `subtaskDnd.ts`, `scheduleDrop.ts`) because jsdom cannot drive a real gesture — component tests assert wiring, gestures are verified live.
- Do not commit local-only files: `seed-dev.mjs`, `.env.run`, `packages/db/.env*`, `design_handoff_notreclaim/`, `review/`.
- This dev machine has no sudo: Node lives in `~/.local`, and Postgres is a userspace cluster.
