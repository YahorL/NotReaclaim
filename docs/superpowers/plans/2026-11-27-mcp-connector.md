# MCP Connector for Claude Duet — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Claude Duet read and change the owner's NotReclaim tasks and schedule through a remote MCP server (Streamable HTTP and OAuth with Google-only sign-in), published on a separate Funnel node, revocable from Settings, and off unless `MCP_PUBLIC_URL` is set.

**Architecture:** Everything runs inside the existing Fastify server (spec, Approach A).
- **Shared services.** The route bodies that MCP tools reuse move into `packages/server/src/services/*`, so routes and tools run the same repo calls, `withUserLock` sections and `afterMutation` calls.
- **OAuth AS.** A hand-written authorization server lives in `packages/server/src/mcp/oauth/*`. It uses CIMD clients, a signed `mt` tx token bound to a cookie nonce, a Google identity-only sign-in, a server-rendered consent page, and opaque DB tokens (`OAuthGrant/AuthCode/AccessToken/RefreshToken`).
- **MCP endpoint.** `POST /mcp` builds a stateless `StreamableHTTPServerTransport` and an `McpServer` for each request, with `userId` held in a closure.
- **Public surface.** Every MCP/OAuth route and the public-host gate are registered only when `MCP_PUBLIC_URL` is set. A `tailscale` sidecar (Funnel) forwards to a non-published Caddy `:8081` site, which allowlists paths and stamps `X-NotReclaim-Surface: public`.

**Tech Stack:** TypeScript (ESM, strict), Fastify 4.29, zod 3.25, Prisma 5 + Postgres, `@modelcontextprotocol/sdk` 1.32.2, luxon, React 18 + TanStack Query, vitest, Docker Compose + Caddy + Tailscale.

**Spec:** `docs/superpowers/specs/2026-11-27-mcp-connector-design.md` (approved by the owner, binding; read it in full before any task). Code references in the spec point to this branch's code (the tracking chain `fix/b2c-start-exact`).

## Global Constraints

- **Git.**
  - Never run branch-switching or history-rewriting commands: `checkout`, `switch`, `restore`, `reset`, `stash`, `rebase`, `commit --amend`. Work on `feat/mcp-connector`.
  - Run `git add` with explicit paths only, including `package-lock.json` when deps change.
  - Never add `*.tsbuildinfo`, `seed-dev.mjs`, `.env*`, `review/`, `notreclaim-redesign/` or `.claude/`.
  - One commit per task, with the message given in the task. No attribution trailer.
- **Baseline.** Run `npm run build` before the first test run of each task. Stale `dist/` makes `npm test -w @notreclaim/server` report 98 false failures. The server baseline after a build is **484 tests / 28 files, all green**.
- **Every task ends green.** Run `npm run build && npm test` and `npm run typecheck -w @notreclaim/server`. With the db tests, the full suite needs local Postgres (see "DB tests" below).
- **Cross-package changes.** Packages import each other's `dist/`. After changing `packages/db` or `packages/google`, run `npm run build -w @notreclaim/<pkg>` before the server typechecks or tests against it.
- **DB tests.**
  - `@notreclaim/db` tests are integration tests that use `packages/db/.env.test`, which exists in this checkout.
  - Postgres is a userspace cluster in `~/.local/pgdata`. If a db test cannot connect, follow `/home/nyx-ai/.claude/projects/-home-nyx-ai-Projects-NotReclaim/memory/local-postgres.md` to start it.
  - Never report a db test as passing without having run it.
- **Code conventions.**
  - Backend relative imports carry explicit `.js` extensions.
  - Web imports are extensionless and never `import React`.
  - Tailwind uses literal class strings only.
  - Web tests run through their script (`TZ=UTC`); never bypass it.
- **Feature flag.** With `MCP_PUBLIC_URL` unset (or empty), the app behaves exactly as before, apart from the unpin fix (Task 1) and the connected-apps API/section (Task 16). That means no `/mcp`, `/oauth/*` or `/.well-known/*` routes and no host gate.
- **Lock rule** (spec, Risks 8).
  - Every tool that writes blocks (`pin_task`, `move_block`, `unpin_block`) or changes a status that leaves the plan (`update_task`, `complete_task`, `move_task_on_board` to backlog) runs exactly its route's `withUserLock` section, through the shared service.
  - `afterMutation` is called only after the section returns.
  - Never await a replan while holding the lock. It is not re-entrant, so this deadlocks.
- **`delete_task`** leaves its Google events behind. This is a known pre-existing bug and out of scope: do not fix it, and do not make it worse.
- **Dependency pins (exact).**
  - `@modelcontextprotocol/sdk@1.32.2`. Not `@modelcontextprotocol/server@2.x`, which needs zod 4; the repo is on zod 3.25.
  - `@fastify/formbody@7.4.0` and `@fastify/cookie@9.4.0` (the Fastify 4 lines).
  - `luxon@3.7.2` and `@types/luxon@3.7.1` (dev): the hoisted versions, newly direct deps of `packages/server`.
  - Raise the server's `zod` range to `^3.25.0` (the SDK's peer floor).
  - Inspector (live check only, never a dependency): `@modelcontextprotocol/inspector@2.15.0`.
  - Sidecar image: `tailscale/tailscale:v1.104.7`.
- **Spec values (verbatim).**
  - Token formats and lifetimes:
    - access tokens are prefixed `nra_` and live 1 h;
    - refresh tokens are prefixed `nrr_`, last 30 d idle and rotate on every use;
    - auth codes last ≤ 60 s and are single-use;
    - the tx token lasts 10 min;
    - every secret is 256-bit random and stored only as a SHA-256 hash.
  - Allowlist defaults: client hosts `claude.ai`; redirect URIs `https://claude.ai/api/mcp/auth_callback`; IP allowlist `160.79.104.0/21`.
  - 401 header: `WWW-Authenticate: Bearer resource_metadata="<MCP_PUBLIC_URL>/.well-known/oauth-protected-resource/mcp", error="invalid_token"`.
  - Page headers: `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' <origins of MCP_ALLOWED_REDIRECT_URIS>`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`.
  - Priority labels: `critical|high|medium|low` ⇔ `priority ≤1 / 2 / 3 / ≥4`; writes use 1/2/3/4.
- **Secrets.** Never log tokens, codes, or `/oauth/*` query strings (spec threat model).

## Review Focus

1. **HTML in a CIMD `client_name`.** A name like `<img src=x onerror=…>` must show as literal text on the public consent page, never as markup. Test: Task 8, `consent page escapes HTML in client_name`.
2. **An offsetless wall time that does not exist** (DST gap, e.g. `2026-03-08T02:30` in `America/New_York`). It should resolve forward (03:30 EDT), and the tool output should echo the resolved time so the agent sees the shift. Test: Task 11, `nonexistent DST wall time resolves forward`.
3. **A block replaced by a replan while the tool waited for the lock.** It should be a clear tool error pointing to `get_calendar`, never a 500 or a write to a stale row. Test: Task 15, `move_block on a block a replan removed while waiting → error naming get_calendar`.
4. **More than 200 tasks.** `list_tasks` should return at most the cap and say it truncated, never a result past ~150k chars. Test: Task 12, `list_tasks caps at 200 and reports truncated`.
5. **An inverted or oversized `get_calendar` range** (`from > to`, or more than 31 days). It should be a readable `bad_request`, not an empty list or a huge payload. Test: Task 12, `get_calendar rejects an inverted or over-31-day range`.

## File Structure

**Server (`packages/server/src/`)**
- `services/context.ts`: `ServiceContext`.
- `services/tasks.ts`, `services/subtasks.ts`, `services/blocks.ts`: route bodies moved here (the locked sections included). Routes become thin callers.
- `block-removal.ts`: delete a block row together with its mirrored event, under the lock. Shared by `DELETE /schedule/:id` and the unpin fix.
- `connected-apps-routes.ts`: `GET` and `DELETE /auth/connected-apps` (web session guard).
- `log-redaction.ts`: a request-log serializer that strips query strings from `/oauth/*` and `/auth/google/callback`.
- `mcp/`:
  - `public-surface.ts`: flag wiring, host gate, metadata, rate limits, and scoped plugins.
  - `host-gate.ts`, `metadata.ts`, `rate-limit.ts`, `ip-allowlist.ts`.
  - `oauth/`:
    - `constants.ts`, `crypto.ts`, `cimd.ts`, `tx.ts`, `pages.ts`;
    - `authorize-routes.ts`: authorize, Google callback, consent;
    - `token-route.ts`.
  - `bearer.ts`, `endpoint.ts`, `server.ts` (`createMcpServer` and the instructions), `context.ts` (`ToolContext`).
  - `time.ts`, `priority.ts`, `board.ts`, `views.ts`: pure helpers and output shapes.
  - `tools/registry.ts`, `tools/read.ts`, `tools/tasks.ts`, `tools/board.ts`, `tools/blocks.ts`.

**DB:** `packages/db/prisma/schema.prisma` (4 models), migration `20261127000000_oauth_grants`, `src/repositories/oauth-repository.ts`.

**Google:** `packages/google/src/client.ts` + `google-client.ts`, which gain identity-only methods.

**Web:** `api/types.ts`, `client.ts`, `queries.ts`, `settings/ConnectedAppsSection.tsx`, `pages/Settings.tsx`, `vite.config.ts`.

**Deploy:** `docker-compose.yml`, `docker/Caddyfile`, `docker/tailscale-mcp/serve.json`, `.env.example`, `docs/deploy/mcp-connector.md`.

---

### Task 1: Unpin fix — unpinning an unkeyed, never-Started, not-yet-begun task block removes it (web + server)

**Files:**
- Create: `packages/server/src/block-removal.ts`
- Modify: `packages/server/src/schedule-routes.ts` (the `PATCH /schedule/:id` route, plus the `DELETE /schedule/:id` route so it uses the shared helper)
- Test: `packages/server/test/unpin.test.ts` (new)
- Modify: `packages/web/src/api/types.ts`, `packages/web/src/api/client.ts` (the `updateScheduledBlock` type)
- Test: `packages/web/src/api/client.test.ts`, `packages/web/src/api/queries.test.tsx`

**Interfaces:**
- Consumes: none.
- Produces:
  - `removeBlockAndEvent(app: FastifyInstance, deps: Pick<AppDeps,'repos'|'google'>, userId: string, row: ScheduledBlock, token: PrefetchedToken | null, onFailure: { fields: Record<string, unknown>; message: string }): Promise<void>`, called under the lock. It removes the event (when there is a token), then deletes the row, and tolerates `NotFoundError`.
  - `isOrphanOnUnpin(row: ScheduledBlock, now: number): boolean` is `row.taskId != null && row.engineKey == null && row.startedAt == null && row.startsAt.getTime() > now`. It lives in `block-removal.ts`.
  - `PATCH /schedule/:id` answers **200 `{ id: string; removed: true }`** when it deleted the row. Otherwise it answers with the block, as today.
  - Web: `export interface RemovedBlock { id: string; removed: true }`; `ApiClient.updateScheduledBlock(id, patch): Promise<ScheduledBlock | RemovedBlock>`.

- [ ] **Step 1: Write the failing reproduction test.** Use the real-replan harness from `test/schedule.test.ts` (`POST /schedule/:id/stop` → "automatic tracking…", ~line 586) and from `test/block-route-lock.test.ts` ("server wiring", ~line 361): `makeReplan` with `isConnected: async () => false` and `planLocally` over the `buildTestApp` fakes, with the app's own lock passed as `exclusive`.
  - Seed:
    - `now = 2026-01-05T08:00Z`;
    - settings with working hours Monday 09:00–17:00 and `horizonDays: 1`;
    - task `t1` lasting 1 h (`minChunkMs = maxChunkMs = 3_600_000`);
    - block `b1` for task `t1`, 14:00–15:00, `pinned: true`, `engineKey: null`, `startedAt: null`, `googleEventId: 'ev1'`, `googleCalendarId: 'cal'`;
    - `accessToken: 'at'` and a `deleteEvent` spy.

```ts
it('unpinning a hand-placed, never-started block that has not begun removes it and the replan places the task once', async () => {
  const res = await inject('PATCH', '/schedule/b1', { pinned: false });
  expect(res.statusCode).toBe(200);
  await vi.waitFor(() => expect(emitted.some((e) => e.type === 'schedule.updated')).toBe(true));
  expect(await scheduledBlocks.findById('u1', 'b1')).toBeNull();
  const rows = (await scheduledBlocks.listByUserInRange('u1', new Date(0), new Date(8.64e15))).filter((r) => r.taskId === 't1');
  expect(rows.reduce((ms, r) => ms + (r.endsAt.getTime() - r.startsAt.getTime()), 0)).toBe(3_600_000);
});
```

- [ ] **Step 2: Run it and confirm it fails.** Run `npm run build && npm test -w @notreclaim/server -- test/unpin.test.ts`. The expected failure is that `b1` is still present (its row stays, unkeyed and unpinned, and the task gets 2 h of blocks). **If this step passes, STOP and report:** the bug the spec describes would not exist on this code.
- [ ] **Step 3: Add the remaining tests** to `test/unpin.test.ts`. The red test from Step 1 stays.
  - `responds 200 { id: 'b1', removed: true } and announces schedule + tasks` asserts the body and that a `data.changed` event with `['schedule','tasks']` was emitted.
  - `removes the Google event, and the replan starts only after the lock is released` uses `lockProbe()` from Task 2. Since that does not exist yet, record `lock.held()` inside a custom `replan` here. It asserts `deleteEvent` was called with `('at','cal','ev1')` and that `heldAtReplan` equals `[0]`.
  - `it.each` over keyed (`engineKey: 'task:t1:0'`), begun (`startsAt ≤ now`), Started (`startedAt` set) and habit (`taskId: null, habitId: 'h1'`): `stays a plain unpin: %s`. The row is still present with `pinned: false`, and `deleteEvent` is not called.
  - `a block mirrored by a replan while the request waited: lets go, fetches a token, retakes the lock, removes the event` follows the `block-route-lock.test.ts` DELETE case at ~line 239.
  - `a drag (pinned: true) never looks up a Google token` asserts the `getAccessToken` spy was not called.
- [ ] **Step 4: Implement it.** Extract `removeBlockAndEvent` from the DELETE route's locked body and make DELETE use it, with unchanged behaviour (its tests must stay green). Then change PATCH:
  - When `body.pinned === false`, peek at the row unlocked. If `isOrphanOnUnpin(peek, now)` and `isMirrored(peek)`, prefetch a token before taking the lock.
  - Under the lock, re-read the row (missing → `NotFoundError`).
  - If the patch unpins and `isOrphanOnUnpin(row, now)`:
    - if `isMirrored(row)` and there is no token, return `'needs-token'`;
    - otherwise call `removeBlockAndEvent` and return `{ id, removed: true }`.
  - Otherwise, update as before.
  - Retry once with a token on `'needs-token'`.
  - After the lock: `announceBlockWrite` + `afterMutation`, exactly as today.
  - `now` is `deps.now()`, read at arrival.
- [ ] **Step 5: Web.**
  - Add `RemovedBlock` and widen `updateScheduledBlock`'s return type.
  - Add the client test `updateScheduledBlock passes a { id, removed: true } answer through`.
  - Add the queries test `an unpin whose PATCH answers removed settles without rollback and refreshes the schedule`. It follows the existing `useUpdateScheduledBlockMutation` tests (~line 79): the optimistic list is not restored and `updateScheduledBlock` is called with `('b1', { pinned: false })`.
  - No component change is needed: the mutation never reads the response, and the refetch drops the row.
- [ ] **Step 6: Verify.** Run `npm run build && npm test -w @notreclaim/server && npm test -w @notreclaim/web && npm run typecheck -w @notreclaim/server`. All suites should be green, with server at 484 plus the new tests.
- [ ] **Step 7: Commit** with `git add packages/server/src/block-removal.ts packages/server/src/schedule-routes.ts packages/server/test/unpin.test.ts packages/web/src/api/types.ts packages/web/src/api/client.ts packages/web/src/api/client.test.ts packages/web/src/api/queries.test.tsx` and `git commit -m "fix(server): unpinning a hand-placed block that has not begun removes it so the replan re-places its time"`.

### Task 2: `afterMutation` returns the replan promise; task and subtask services

**Files:**
- Create: `packages/server/src/services/context.ts`, `packages/server/src/services/tasks.ts`, `packages/server/src/services/subtasks.ts`
- Modify: `packages/server/src/app.ts`, `packages/server/src/task-routes.ts`, `packages/server/src/subtask-routes.ts`
- Modify: `packages/server/test/fakes.ts` (`buildTestApp` also returns `deps`; add `serviceContext()`)
- Create: `packages/server/test/helpers/lock-probe.ts`
- Test: `packages/server/test/services-tasks.test.ts` (new). `tasks.test.ts` and `subtask-routes.test.ts` must stay **unchanged**.

**Interfaces:**
- Consumes: none.
- Produces:
  - `AfterMutation = (userId, change?) => Promise<void>`. It resolves when `replanAfterMutation` settles and never rejects.
  - `export function makeAfterMutation(app: FastifyInstance, deps: AppDeps): AfterMutation` (in `app.ts`). `buildApp` uses it.
  - `export interface ServiceContext { app: FastifyInstance; deps: AppDeps; afterMutation: AfterMutation }`.
  - `services/tasks.ts`:
    - `type CreateTaskBody = z.infer<typeof createTaskSchema>` and `type UpdateTaskBody = z.infer<typeof updateTaskSchema>`.
    - `createTask(ctx, userId, body: CreateTaskBody): Promise<{ task: Task; replan: Promise<void> }>`.
    - `updateTask(ctx, userId, id: string, body: UpdateTaskBody): Promise<{ task: Task; replan: Promise<void> }>`. This covers the merged chunk check, `completedAt`, and `endTaskRunningPieces` under the lock on `LEAVES_PLAN`.
    - `deleteTask(ctx, userId, id): Promise<{ replan: Promise<void> }>`.
    - `withSpent<T extends { id: string }>(ctx, userId, tasks: T[]): Promise<Array<T & { spentMs: number }>>`: the old `attachSpent`, with no purge.
    - `assertOwnCategory` and `LEAVES_PLAN` are exported from here.
  - `services/subtasks.ts`:
    - `createSubtask(ctx, userId, body: { taskId: string; title: string }): Promise<Subtask>`.
    - `updateSubtask(ctx, userId, id, body: UpdateSubtaskBody): Promise<Subtask>`.
    - `deleteSubtask(ctx, userId, id): Promise<void>`.
    - Each emits `task.changed` as the routes do today, and never replans.
  - Test helpers:
    - `serviceContext(built: ReturnType<typeof buildTestApp>): ServiceContext` in `fakes.ts`.
    - `lockProbe(): { withUserLock: WithUserLock & { held(): number }; replan: AppDeps['replan']; heldAtReplan: number[] }` in `test/helpers/lock-probe.ts`. Its `replan` pushes `withUserLock.held()` and resolves the zero `ReconcileResult`. **Every later write-tool task asserts `expect(probe.heldAtReplan.every((n) => n === 0)).toBe(true)` with it.**

- [ ] **Step 1: Write the failing tests** in `test/services-tasks.test.ts`:
  - `updateTask to completed ends a running piece under the lock and calls afterMutation only after it`: a running frozen piece in automatic tracking; `buildTestApp({ withUserLock: probe.withUserLock, replan: probe.replan })`. Assert the piece is pinned and ended, then `await result.replan` and check `probe.heldAtReplan` is `[0]`.
  - `createTask's replan promise resolves after the replan ran`: `await (await createTask(...)).replan`, then a `schedule.updated` event has been emitted.
  - `withSpent never purges`: the `purgeCompletedBefore` spy is not called.
- [ ] **Step 2: Run** `npm test -w @notreclaim/server -- test/services-tasks.test.ts`. Expected: FAIL (the modules don't exist).
- [ ] **Step 3: Implement it.** Move the code unchanged: the bodies of `POST`/`PATCH`/`DELETE /tasks` and the subtask routes move into the services. Routes keep parsing (zod), the `GET /tasks` purge and the HTTP codes, then call the services, ignoring `replan`. `afterMutation` returns the promise from `replanAfterMutation`.
- [ ] **Step 4: Verify.** Run `npm run build && npm test -w @notreclaim/server && npm run typecheck -w @notreclaim/server`: green. Also check `git diff --stat -- packages/server/test/tasks.test.ts packages/server/test/subtask-routes.test.ts`, which should show no changes.
- [ ] **Step 5: Commit** with `git add` of the files above and `git commit -m "refactor(server): task and subtask route bodies as services; afterMutation returns the replan promise"`.

### Task 3: Block services, guard hooks and `BadRequestError`

**Files:**
- Create: `packages/server/src/services/blocks.ts`
- Modify: `packages/server/src/schedule-routes.ts` (`POST` and `PATCH /schedule` become thin; the other routes are untouched), `packages/server/src/errors.ts`
- Test: `packages/server/test/services-blocks.test.ts` (new) and `packages/server/test/errors.test.ts`. `schedule.test.ts`, `block-route-lock.test.ts` and `unpin.test.ts` must stay **unchanged**.

**Interfaces:**
- Consumes: `ServiceContext`, `lockProbe` (Task 2), `removeBlockAndEvent`, `isOrphanOnUnpin` (Task 1).
- Produces:
  - `export class BadRequestError extends Error`, which `mapDomainError` maps to `{ status: 400, code: 'bad_request' }`.
  - `type BlockPatch = { startsAt?: Date; endsAt?: Date; pinned?: boolean }`.
  - `type UpdateBlockResult = { kind: 'updated'; block: ScheduledBlock } | { kind: 'removed'; id: string }`.
  - `createPinnedBlock(ctx, userId, input: { taskId: string; startsAt: Date; endsAt: Date }, check?: (task: TaskWithSubtasks, now: number) => void): Promise<{ block: ScheduledBlock; replan: Promise<void> }>`:
    - it reads the task unlocked first (404), as today;
    - with `check`, it re-reads the task **under the lock** and runs `check` before creating (a throw writes nothing).
  - `updateBlock(ctx, userId, id, patch: BlockPatch | ((row: ScheduledBlock, now: number) => BlockPatch)): Promise<{ result: UpdateBlockResult; replan: Promise<void> }>`:
    - the function form is evaluated on the row re-read under the lock, and may throw `BadRequestError`;
    - it peeks unlocked only when the patch is a function or has `pinned === false`;
    - it includes the Task 1 unpin path and its `needs-token` retry;
    - `now` is read once at arrival.

- [ ] **Step 1: Write the failing tests** in `test/services-blocks.test.ts`:
  - `updateBlock with a patch function computes from the row as read under the lock`: hold the lock, move the row, release, and the function sees the moved row.
  - `a patch function that throws BadRequestError writes nothing, releases the lock, and never replans`: `withUserLock.held()` is 0 afterwards and `probe.heldAtReplan` is `[]`.
  - `createPinnedBlock runs check on a fresh task read under the lock`: complete the task while the lock is held, then `check` sees `status: 'completed'`.
  - `afterMutation is never called inside the lock` (both functions, using `lockProbe`).
  - In `errors.test.ts`: `maps BadRequestError to 400 bad_request`.
- [ ] **Step 2: Run** the new file. Expected: FAIL (no module).
- [ ] **Step 3: Implement it.** Move the POST and PATCH bodies (including the Task 1 logic) into `services/blocks.ts`, and have the routes call them. PATCH replies with `result.block`, or with `{ id, removed: true }`.
- [ ] **Step 4: Verify.** Run `npm run build && npm test -w @notreclaim/server && npm run typecheck -w @notreclaim/server`: green. Check `git diff --stat` on the three unchanged test files: empty.
- [ ] **Step 5: Commit** with `git commit -m "refactor(server): block create/update as services with locked guard hooks; BadRequestError"`.

### Task 4: Session hardening and MCP config

**Files:**
- Modify: `packages/server/src/auth/token.ts`, `packages/server/src/config.ts`
- Test: `packages/server/test/auth.test.ts`, `packages/server/test/ws.test.ts`, `packages/server/test/config.test.ts`

**Interfaces:**
- Consumes: none.
- Produces:
  - `sessionUserId(payload: Record<string, unknown>): string | null` returns null unless `sub` is a non-empty string **and** the payload has none of `aud`, `typ` or `mt`.
  - `interface McpConfig { publicUrl: string; resource: string; publicHost: string; secure: boolean; allowedClientHosts: string[]; allowedRedirectUris: string[]; staticClientId?: string; clientIpHeader?: string; ipAllowlist: string[] }`
  - `loadMcpConfig(env?: NodeJS.ProcessEnv): McpConfig | undefined` behaves as follows:
    - undefined when `MCP_PUBLIC_URL` is unset or `''`;
    - `publicUrl` has no trailing slash, and `resource = publicUrl + '/mcp'`;
    - `publicHost = new URL(publicUrl).host.toLowerCase()`, including the port;
    - `secure = protocol === 'https:'`;
    - lists are comma-separated, trimmed, and empty entries are dropped;
    - `clientIpHeader` is lowercased;
    - the defaults are those in Global Constraints.
- New env: `MCP_STATIC_CLIENT_ID` is the open-question-2 fallback and the local Inspector client. `MCP_CLIENT_IP_HEADER` is the header that carries the verified client IP. When it is unset, there are no per-IP limits and no IP allowlist.

- [ ] **Step 1: Write the failing tests.**
  - `auth.test.ts` (`it.each`): `a JWT carrying %s is not a session` for `{ sub:'u1', mt:{} }`, `{ sub:'u1', aud:'x' }` and `{ sub:'u1', typ:'x' }`. Each is signed with `app.jwt.sign` and sent to `GET /tasks`, which answers 401.
  - `ws.test.ts`: `parseWsAuth rejects a JWT carrying mt`.
  - `config.test.ts`:
    - `loadMcpConfig is undefined for an unset or empty MCP_PUBLIC_URL`;
    - `derives resource, host and the defaults`, which checks `resource === 'https://nr-mcp.t.ts.net/mcp'`, `allowedClientHosts` `['claude.ai']`, `allowedRedirectUris` `['https://claude.ai/api/mcp/auth_callback']` and `ipAllowlist` `['160.79.104.0/21']`;
    - `rejects http on a non-loopback host, a URL with a path, query or hash, a non-absolute redirect URI and a bad CIDR`;
    - `accepts http://127.0.0.1:3000 and http://localhost:3000 as secure: false`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.** Validate CIDRs with `net.BlockList`: `addSubnet` throws on invalid input; support IPv4 and IPv6.
- [ ] **Step 4: Verify** with the build, the server tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): reject non-session JWT payloads; MCP config (off unless MCP_PUBLIC_URL)"`.

### Task 5: OAuth tables and repository

**Files:**
- Modify: `packages/db/prisma/schema.prisma` (add 4 models; add relation fields on `User`)
- Create: `packages/db/prisma/migrations/20261127000000_oauth_grants/migration.sql`
- Create: `packages/db/src/repositories/oauth-repository.ts`; Modify: `packages/db/src/index.ts` (export the factory, its types and the model types)
- Test: `packages/db/test/repositories/oauth-repository.test.ts` (new)

**Interfaces:**
- Consumes: none.
- Produces the Prisma models, with every `DateTime` as `@db.Timestamptz`:
  - `OAuthGrant` has `id` (uuid), `userId`, `clientId`, `clientName`, `createdAt`, `lastUsedAt?` and `revokedAt?`. It relates to `User` with `onDelete: Cascade`, has `@@index([userId])`, and holds `accessTokens`, `refreshTokens` and `authCodes`.
  - `OAuthAuthCode` has `id`, `codeHash @unique`, `userId`, `clientId`, `clientName`, `codeChallenge`, `redirectUri`, `resource`, `expiresAt`, `usedAt?`, `grantId?` and `createdAt`. It relates to `User` (Cascade) and to `OAuthGrant` (`onDelete: SetNull`).
  - `OAuthAccessToken` has `id`, `tokenHash @unique`, `grantId`, `resource`, `expiresAt` and `createdAt`, and relates to its grant with Cascade.
  - `OAuthRefreshToken` has `id`, `tokenHash @unique`, `grantId`, `expiresAt`, `usedAt?` and `createdAt`, and relates to its grant with Cascade.
- Produces `createOAuthRepository(prisma)` and `type OAuthRepository`, with these types:
  - `TokenInput = { tokenHash: string; expiresAt: Date }`.
  - `RedeemResult = { kind: 'ok'; code: OAuthAuthCode } | { kind: 'reused'; grantId: string | null } | { kind: 'invalid' }`.
  - `RotateResult = { kind: 'ok'; grant: OAuthGrant } | { kind: 'reused'; grantId: string } | { kind: 'invalid' }`.
- The repository's methods:
  - `createAuthCode(data: Omit<OAuthAuthCode,'id'|'usedAt'|'grantId'|'createdAt'>): Promise<void>`.
  - `redeemAuthCode(codeHash, now: Date): Promise<RedeemResult>` is one conditional `updateMany` (`usedAt null`, `expiresAt > now`). On a miss, it reports `reused` if the row exists with `usedAt` set, and `invalid` otherwise.
  - `createGrant(input: { userId; clientId; clientName; authCodeId: string; access: TokenInput & { resource: string }; refresh: TokenInput }): Promise<OAuthGrant>` runs in one transaction: it creates the grant, sets `code.grantId`, and creates both tokens.
  - `findActiveAccessToken(tokenHash, now): Promise<{ grantId: string; userId: string; clientId: string; resource: string; lastUsedAt: Date | null } | null>`. This requires `expiresAt > now` and `grant.revokedAt == null`.
  - `rotateRefreshToken(tokenHash, clientId: string, now, next: { access: TokenInput & { resource: string }; refresh: TokenInput }): Promise<RotateResult>` runs in one transaction. A conditional `updateMany` sets `usedAt` where it is null, the token has not expired, the grant is not revoked, and `grant.clientId === clientId`. When that wins, it creates the new pair; otherwise it reports `reused` (the row was already used) or `invalid`.
  - `revokeGrant(grantId, now): Promise<void>` stamps `revokedAt` if it is null and deletes the grant's access and refresh tokens.
  - `touchGrant(grantId, now): Promise<void>`.
  - `listActiveGrants(userId): Promise<OAuthGrant[]>` returns grants with `revokedAt` null, newest first.
  - `revokeGrantForUser(userId, grantId, now): Promise<boolean>` is owner-scoped; it returns false when not found or already revoked.

- [ ] **Step 1: Write the failing tests** in `oauth-repository.test.ts` (house pattern: `invite-code-repository.test.ts`):
  - `redeemAuthCode consumes once; the second redeem is reused with its grantId`;
  - `two concurrent redeems: exactly one ok` (`Promise.all`);
  - `an expired code is invalid and is not consumed`;
  - `createGrant creates the grant and both tokens and links the code`;
  - `findActiveAccessToken is null for unknown, expired and revoked`;
  - `rotateRefreshToken issues a new pair and marks the old used; a replay is reused; expired or wrong client is invalid`;
  - `revokeGrant deletes tokens and hides the grant from listActiveGrants`;
  - `revokeGrantForUser is owner-scoped`;
  - `deleting the user cascades grants, codes and tokens`.
- [ ] **Step 2: Add the models and the migration.** From `packages/db`, run `npx prisma migrate dev --name oauth_grants --create-only`. If it refuses because the environment is non-interactive, hand-write `migration.sql` following the latest migration's SQL style. Rename the folder to `20261127000000_oauth_grants`, so it sorts after `20261125000000_settings_require_start_since`. Then run `npm run prisma:deploy` and `npm run prisma:generate`. Apply the migration to the test database too: the db test global setup migrates `TEST_DATABASE_URL`; check `test/global-setup.ts`.
- [ ] **Step 3: Run** `npm test -w @notreclaim/db -- test/repositories/oauth-repository.test.ts`. Expected: FAIL (no repository).
- [ ] **Step 4: Implement the repository.**
- [ ] **Step 5: Verify.** Run `npm run build -w @notreclaim/db && npm test -w @notreclaim/db && npm run build && npm test`: green. Expect the db suite at its baseline plus the new tests.
- [ ] **Step 6: Commit** with `git commit -m "feat(db): OAuth grants, codes and opaque tokens with atomic redeem, rotate and revoke"`.

### Task 6: Google identity-only sign-in methods

**Files:**
- Modify: `packages/google/src/client.ts` (`GoogleClient`, `GoogleIdentity`), `packages/google/src/google-client.ts`, `packages/google/src/index.ts` (export the type), `packages/google/test/fakes.ts`
- Modify: `packages/server/src/app.ts` (widen the `AppDeps.google.client` `Pick`), `packages/server/test/fakes.ts` (fake impls + `TestAppOptions.identity?`)
- Test: `packages/google/test/google-client-identity.test.ts` (new)

**Interfaces:**
- Consumes: none.
- Produces:
  - `interface GoogleIdentity { googleUserId: string; email: string; emailVerified: boolean }`.
  - `GoogleClient.getIdentityConsentUrl(redirectUri: string, state: string): string` uses scope `['openid','email']`, `prompt: 'select_account'`, and **no** `access_type` and no calendar scope.
  - `GoogleClient.exchangeIdentityCode(code: string, redirectUri: string): Promise<GoogleIdentity>`:
    - it requires `id_token` and verifies it with `verifyIdToken({ audience: clientId })`;
    - it never requires or returns a refresh token;
    - a missing `id_token`, `sub` or `email` → `GoogleAuthError`.
  - `AppDeps.google.client` becomes `Pick<GoogleClient, 'getConsentUrl'|'insertEvent'|'deleteEvent'|'patchEvent'|'getIdentityConsentUrl'|'exchangeIdentityCode'>`.
  - Server fakes:
    - `TestAppOptions.identity?: GoogleIdentity | Error` (default `{ googleUserId: 'g-1', email: 'a@example.com', emailVerified: true }`);
    - `buildTestApp` also returns `identityCalls: Array<{ code: string; redirectUri: string }>`.

- [ ] **Step 1: Write the failing tests.** Mock `google-auth-library` as `google-client-refresh.test.ts` does, with `generateAuthUrl`, `getToken` and `verifyIdToken` spies.
  - `getIdentityConsentUrl asks for openid email with select_account and no offline access`: the captured options have `scope` `['openid','email']` and `prompt` `'select_account'`, and `access_type` is undefined.
  - `exchangeIdentityCode verifies the id_token against the client id and needs no refresh token`: `getToken` resolves `{ tokens: { id_token: 'x', access_token: 'a' } }`, and `verifyIdToken` was called with `{ idToken: 'x', audience: 'cid' }`.
  - `exchangeIdentityCode without an id_token throws GoogleAuthError`.
- [ ] **Step 2: Run** `npm test -w @notreclaim/google -- test/google-client-identity.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Update both fakes so the typecheck passes.
- [ ] **Step 4: Verify.** Run `npm run build -w @notreclaim/google && npm run build && npm test`: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(google): identity-only consent URL and code exchange for MCP sign-in"`.

### Task 7: Public surface — flag wiring, host gate, metadata, rate limits, log redaction

**Files:**
- Create: `packages/server/src/mcp/public-surface.ts`, `mcp/host-gate.ts`, `mcp/metadata.ts`, `mcp/rate-limit.ts`, `packages/server/src/log-redaction.ts`
- Modify: `packages/server/src/app.ts` (add `AppDeps.repos.oauth` and `AppDeps.mcp?`; `buildApp` registers the surface only when `deps.mcp` is set; logger serializers; the `logStream` option), `packages/server/src/server.ts` (construct `createOAuthRepository(prisma)`, `loadMcpConfig()`), `packages/server/package.json` (exact deps; zod `^3.25.0`), `package-lock.json`
- Modify: `packages/server/test/fakes.ts` (`fakeOAuthRepo()` with the same semantics as Task 5; `TestAppOptions.mcp?: Partial<McpConfig> | true`, `mcpFetch?`, `logStream?`)
- Test: `packages/server/test/mcp/public-surface.test.ts` (new)

**Interfaces:**
- Consumes: `McpConfig`/`loadMcpConfig` (Task 4), `OAuthRepository` (Task 5).
- Produces:
  - `AppDeps.repos.oauth: OAuthRepository`. It is always present, so connected-apps (Task 16) works with the flag off.
  - `AppDeps.mcp?: { config: McpConfig; fetch: typeof fetch; replanWaitMs?: number }`. `fetch` is used for CIMD; `replanWaitMs` defaults to 8 000, and tests lower it.
  - `PUBLIC_PATHS: readonly string[]` holds exactly the spec's 8 paths: `/mcp`, the three `/.well-known/…` paths, and `/oauth/authorize|google/callback|consent|token`.
  - `isPublicRequest(req: FastifyRequest, config: McpConfig): boolean` is true when the header `x-notreclaim-surface` is `public`, **or** when the first `x-forwarded-host` value (else `Host`), lowercased, equals `config.publicHost`.
  - `protectedResourceMetadata(config)` and `authorizationServerMetadata(config)` return exactly the spec's JSON. Every URL is built from `config.publicUrl`; there is no `registration_endpoint` and no `revocation_endpoint` (`/oauth/revoke` is not built).
  - `createRateLimiter(opts: { limit: number; windowMs: number; now: () => number }): { hit(key: string): boolean }` is a fixed-window counter. `hit` returns false once the limit is exceeded, and stale keys are pruned.
  - `registerPublicSurface(app, deps, ctx: ServiceContext): void`. This task registers:
    - a root `onRequest` gate: a public request on a path outside `PUBLIC_PATHS` → 404 `{ code: 'not_found' }`, before any auth;
    - `/oauth/*` limiting, as a second root-level `onRequest` hook like the gate, so it also counts paths that have no route yet (Task 7's tests hit `/oauth/…` before Task 8 adds those routes) and 404s: a global ceiling of 120/min, plus 30/min per IP **only** when `clientIpHeader` is set; over the limit → 429 `{ error: 'rate_limited' }`;
    - an encapsulated child scope with `@fastify/formbody` and `@fastify/cookie`, where Tasks 8–9 add their routes;
    - the two metadata routes.
  - `buildApp(input & { logStream?: NodeJS.WritableStream })`. With `logger: true` or `logStream`, the request serializer is `redactReq`.
  - `redactReq(req)` returns `{ method, url, hostname, remoteAddress }` with the query string dropped when the path starts with `/oauth/` or is `/auth/google/callback`.

- [ ] **Step 1: Write the failing tests** in `test/mcp/public-surface.test.ts`:
  - `with MCP off, no MCP/OAuth route exists and nothing is gated`: `/.well-known/oauth-authorization-server` → 404, and `GET /tasks` with `x-notreclaim-surface: public` → 401 (the normal auth).
  - `it.each(['/tasks','/settings','/auth/login','/ws','/','/schedule'])('on the public surface %s → 404')` runs twice, once flagged by header and once by `Host: nr-mcp.t.ts.net`.
  - `protected-resource metadata is exact at both paths`, which checks `resource === 'https://nr-mcp.t.ts.net/mcp'`, `authorization_servers` `['https://nr-mcp.t.ts.net']` and `bearer_methods_supported` `['header']`.
  - `AS metadata: S256, auth method "none", CIMD flag true, no registration_endpoint, URLs from MCP_PUBLIC_URL even with Host: evil.example`.
  - `/oauth/* beyond 120 requests a minute → 429; the window resets` (injected `now`).
  - `request logs never carry /oauth/* query strings`: with `logStream` capturing output, inject `/oauth/google/callback?code=SECRETCODE&state=x`; the joined log does not contain `SECRETCODE`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.** Install with `npm i -w @notreclaim/server -E @modelcontextprotocol/sdk@1.32.2 @fastify/formbody@7.4.0 @fastify/cookie@9.4.0 luxon@3.7.2 && npm i -w @notreclaim/server -D -E @types/luxon@3.7.1`, then set zod to `^3.25.0`. The gate is added on the root instance **before** any route registration, so it covers routes and the 404 handler alike.
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP public surface behind MCP_PUBLIC_URL — host gate, metadata, rate limits, redacted request logs"`.

### Task 8: Authorize, CIMD, Google callback, consent

**Files:**
- Create: `packages/server/src/mcp/oauth/constants.ts`, `crypto.ts`, `cimd.ts`, `tx.ts`, `pages.ts`, `authorize-routes.ts`
- Modify: `packages/server/src/mcp/public-surface.ts` (register the routes in the child scope)
- Test: `packages/server/test/mcp/cimd.test.ts`, `packages/server/test/mcp/authorize.test.ts` (new)

**Interfaces:**
- Consumes: Tasks 4–7 (`McpConfig`, the fake/real `repos.oauth`, `getIdentityConsentUrl`/`exchangeIdentityCode`, the child scope).
- `constants.ts`: `CODE_TTL_MS = 60_000`, `ACCESS_TTL_MS = 3_600_000`, `REFRESH_TTL_MS = 30 * 86_400_000`, `TX_TTL = '10m'`.
- `crypto.ts`:
  - `newSecret(prefix: '' | 'nra_' | 'nrr_'): string` is the prefix plus 32 random bytes in base64url.
  - `sha256Hex(s: string): string`.
  - `verifyPkce(verifier: string, challenge: string): boolean` checks the verifier against `/^[A-Za-z0-9\-._~]{43,128}$/` and compares base64url(sha256(verifier)) to the challenge in constant time.
- `cimd.ts`:
  - `interface ClientMetadata { clientId: string; clientName: string; redirectUris: string[] }` and `class CimdError extends Error`.
  - `createCimdResolver(opts: { allowedHosts: string[]; fetch: typeof fetch; now: () => number; timeoutMs?: number; maxBytes?: number; ttlMs?: number }): { resolve(clientId: string): Promise<ClientMetadata> }`. The defaults are a 5 000 ms timeout, 65 536 bytes and a 3 600 000 ms TTL.
  - It requires an `https:` URL whose host is in `allowedHosts`, checked **before** any fetch.
  - It fetches with `redirect: 'manual'`, so a 3xx response is an error, and with `AbortSignal.timeout`. It caps the body size and requires JSON with `client_id === clientId` and `redirect_uris` as a string array.
  - `clientName` is `client_name`, or the host when that is missing.
  - Results are cached per `clientId` for the TTL.
- `tx.ts`:
  - `type TxClaims = { ph: 'authorize' | 'consent'; cid: string; cn: string; ru: string; cc: string; st?: string; rs: string; n: string; uid?: string; em?: string }`.
  - `signTx(app, claims: TxClaims): string` signs `{ mt: claims }` with `expiresIn: TX_TTL`. It never sets `sub`.
  - `readTx(app, raw: string | undefined, phase: TxClaims['ph']): TxClaims | null`.
  - `txCookieName(config)` is `'__Host-nr_mcp_tx'` when `secure`, else `'nr_mcp_tx'`. The cookie is HttpOnly, SameSite=Lax, Path=/, has Max-Age 600, and is Secure only when `secure`.
  - `csrfFor(jwtSecret: string, nonce: string): string` is an HMAC-SHA256 of `consent:${nonce}`, in base64url.
- `pages.ts`:
  - `escapeHtml(s: string): string`.
  - `pageHeaders(config): Record<string,string>` holds the spec's CSP, where `form-action` is `'self'` plus the distinct origins of `allowedRedirectUris`, along with `no-store` and `no-referrer`.
  - `renderErrorPage(message: string): string` and `renderConsentPage(v: { clientName: string; clientHost: string; email: string; tx: string; csrf: string }): string`.
  - The consent text: "Allow **{clientName}** ({clientHost}) to use your NotReclaim account **{email}**? It will be able to read your tasks and calendar; create, edit, complete and delete tasks; pin, move and unpin task blocks; and reorder your Priorities board." It has Approve/Deny buttons (`name="decision"` with value `approve` or `deny`), and the form posts to `/oauth/consent`.
- Routes (`registerAuthorizeRoutes(scope, deps, config, resolver)`):
  - **`GET /oauth/authorize`**:
    - Validate `response_type=code`; `code_challenge` present with `code_challenge_method=S256`; `redirect_uri` exactly in `allowedRedirectUris`; `resource` absent (it defaults to `config.resource`) or equal to it.
    - Resolve the client: `client_id === staticClientId` means `{ clientName: 'Custom client', redirectUris: allowedRedirectUris }` and no fetch; otherwise use CIMD, and require `redirect_uri ∈ redirectUris`.
    - **Any failure → 400 `renderErrorPage`, never a redirect.**
    - On success: set the nonce cookie, `signTx({ ph:'authorize', … })`, then 302 to `getIdentityConsentUrl(publicUrl + '/oauth/google/callback', tx)`.
  - **`GET /oauth/google/callback?code&state`**:
    - `readTx(state, 'authorize')` must succeed and the cookie must equal `tx.n`.
    - Exchange the code with `exchangeIdentityCode(code, publicUrl + '/oauth/google/callback')`, then look up `users.findByGoogleId(googleUserId)`.
    - With no match, show the error page "This Google account is not linked to a NotReclaim user. Sign in to NotReclaim on your tailnet and link Google in Settings first."
    - On a match, render the consent page with `signTx({ ph:'consent', …, uid, em })` and `csrfFor(nonce)`.
    - Never call `users.create`/`update`/`findByEmail`, `exchangeCodeForLink` or `getConsentUrl`.
  - **`POST /oauth/consent`** (form):
    - `readTx(tx, 'consent')`, the cookie nonce must equal `tx.n`, and `csrf === csrfFor(nonce)`; otherwise → 400 error page.
    - On `deny`: 302 to `ru?error=access_denied&state=…`.
    - On `approve`: `createAuthCode({ codeHash: sha256Hex(code), userId: uid, clientId: cid, clientName: cn, codeChallenge: cc, redirectUri: ru, resource: rs, expiresAt: now + CODE_TTL_MS })`, then 302 to `ru?code=…&state=…&iss=<publicUrl>`.
    - Either way, clear the cookie.
  - All HTML responses carry `pageHeaders`.

- [ ] **Step 1: Write the failing tests.**
  - `cimd.test.ts`:
    - `an unlisted host is rejected before any fetch`;
    - `http client ids are rejected`;
    - `a 302 answer is rejected`;
    - `a body over maxBytes is rejected`;
    - `client_id mismatch is rejected`;
    - `a second resolve within the TTL does not refetch`.
  - `authorize.test.ts` (`buildTestApp({ mcp: true, mcpFetch })`, with the CIMD URL `https://claude.ai/oauth/mcp-oauth-client-metadata`). Authorize:
    - `a valid request sets the nonce cookie and 302s to Google with state = an authorize tx`;
    - `an unlisted client host → 400 page, no fetch`;
    - `a redirect_uri outside the allowlist → 400 page with no Location header`;
    - `CIMD without the redirect_uri → 400 page`;
    - `plain or missing PKCE → 400 page`;
    - `resource mismatch → 400 page; absent → defaults to <url>/mcp`;
    - `MCP_STATIC_CLIENT_ID skips CIMD but still needs an allowlisted redirect`.
  - `authorize.test.ts`, Google callback:
    - `missing or mismatched cookie nonce → 400 page`;
    - `it.each(['closed','invite','open'])('unknown Google id → error page and no user created (%s)')`;
    - `an email match without a linked Google id → error page`;
    - `the callback never calls users.update, users.create or exchangeCodeForLink` (spies);
    - `a linked Google id → consent page naming client, host and email, with the spec's CSP, no-store and no-referrer`;
    - `consent page escapes HTML in client_name` (Review Focus 1): with `client_name: '<img src=x onerror=alert(1)>'`, the body contains `&lt;img` and not `<img`.
  - `authorize.test.ts`, consent:
    - `deny → 302 redirect_uri?error=access_denied&state=…`;
    - `approve → 302 with code, state and iss; the stored code is hashed and carries challenge, redirect, resource, client, user and an expiry of now + 60 s`;
    - `a missing or mismatched csrf or cookie → 400 page and no code`;
    - `an authorize-phase tx is refused at /oauth/consent`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): OAuth authorize via CIMD, Google identity-only callback and explicit consent"`.

### Task 9: Token endpoint

**Files:**
- Create: `packages/server/src/mcp/oauth/token-route.ts`; Modify: `mcp/public-surface.ts`
- Test: `packages/server/test/mcp/token.test.ts` (new)

**Interfaces:**
- Consumes: `crypto.ts`/`constants.ts` (Task 8), `repos.oauth` (Task 5).
- Produces `POST /oauth/token`. It accepts `application/x-www-form-urlencoded` only; any other content type → 400 `invalid_request`.
  - **`grant_type=authorization_code`**:
    - Fields: `code`, `code_verifier`, `redirect_uri`, `client_id`, and optionally `resource`.
    - `redeemAuthCode`. A `reused` result → `revokeGrant(grantId)` when a grant exists, then `invalid_grant`.
    - Then check: PKCE; `redirect_uri` and `client_id` equal the code's; `resource`, when present, equals the code's.
    - Then `createGrant` and the response.
  - **`grant_type=refresh_token`**:
    - Fields: `refresh_token`, `client_id`.
    - `rotateRefreshToken`. A `reused` result → `revokeGrant`.
    - **Every failure → 400 `{ error: 'invalid_grant' }`.**
  - Success body: `200 { access_token: 'nra_…', token_type: 'Bearer', expires_in: 3600, refresh_token: 'nrr_…' }`.
  - Error bodies: `400 { error }` with `invalid_request | invalid_grant | unsupported_grant_type`.
  - Every response carries `Cache-Control: no-store`.
  - Test helper (exported from `test/mcp/oauth-flow.ts`, new): `issueTokens(built, opts?: { userId?: string; clientId?: string }): Promise<{ accessToken: string; refreshToken: string; grantId: string }>`. It drives authorize → callback → consent → token through `app.inject`, and later tasks reuse it.

- [ ] **Step 1: Write the failing tests:**
  - `a valid code → 200 with nra_/nrr_ tokens, expires_in 3600, no-store; the grant is created only now`;
  - `consent without an exchange leaves no grant`;
  - `wrong verifier → 400 invalid_grant`;
  - `an expired code → invalid_grant`;
  - `a reused code → invalid_grant and the first redemption's grant is revoked (its access token no longer resolves)`;
  - `it.each(['redirect_uri','client_id','resource'])('%s mismatch → invalid_grant')`;
  - `refresh rotates: a new pair, and the old refresh token is dead`;
  - `replaying an old refresh token → invalid_grant and the whole grant revoked`;
  - `a refresh for another client_id → invalid_grant`;
  - `unsupported grant_type → unsupported_grant_type`;
  - `a JSON body → invalid_request`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it**, along with `test/mcp/oauth-flow.ts`.
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): OAuth token endpoint with single-use codes and rotating refresh tokens"`.

### Task 10: `/mcp` endpoint — bearer auth, transport, server instructions

**Files:**
- Create: `packages/server/src/mcp/context.ts`, `mcp/bearer.ts`, `mcp/ip-allowlist.ts`, `mcp/server.ts`, `mcp/endpoint.ts`, `mcp/tools/registry.ts` (no tools yet)
- Modify: `mcp/public-surface.ts` (register the endpoint; apply the IP allowlist to `/mcp` and `/oauth/token`)
- Test: `packages/server/test/mcp/endpoint.test.ts` (new)

**Interfaces:**
- Consumes: `ServiceContext`/`makeAfterMutation` (Task 2), `issueTokens` (Task 9), `findActiveAccessToken`/`touchGrant` (Task 5).
- `context.ts`: `interface ToolContext extends ServiceContext { userId: string; replanWaitMs: number }`. `replanWaitMs` is 8 000 in production; tests pass a small value through `AppDeps.mcp.replanWaitMs?`.
- `bearer.ts`: `makeMcpAuth(deps, config, failures: ReturnType<typeof createRateLimiter>): (req, reply) => Promise<void>`:
  - Only `Authorization: Bearer nra_…` is looked up. Anything else is a failure.
  - It looks up `sha256Hex` → `findActiveAccessToken(hash, now)`; `resource === config.resource`; `users.findById(userId)` must exist.
  - It sets `request.userId`, and touches the grant at most once per 60 s per grant (an in-process map).
  - A failure → 401 with the spec's `WWW-Authenticate` header and `{ error: 'invalid_token' }`, and counts toward a failure limiter of 30/min. It is keyed per IP when `clientIpHeader` is set, else by one global key.
  - Once that limit is exceeded, failing requests (on that key) → 429 instead of 401. **A request with a valid token always passes**: the lookup still runs and only failures are throttled, so junk traffic can never lock out the real client.
  - It never calls `jwtVerify`.
- `ip-allowlist.ts`: `makeIpAllowlist(config): ((req) => boolean) | null`. It is null unless `clientIpHeader` is set; then it reads the first IP in that header and checks it against a `net.BlockList` built from `ipAllowlist`. Outside the list → 403 `{ error: 'forbidden' }`. It applies to `/mcp` and `/oauth/token` only.
- `server.ts`:
  - `createMcpServer(ctx: ToolContext): McpServer` is `new McpServer({ name: 'notreclaim', version }, { instructions: MCP_INSTRUCTIONS })` followed by `registerTools(server, ctx)`.
  - `MCP_INSTRUCTIONS` must state, in plain words:
    - NotReclaim **auto-schedules**: you add or change tasks, and NotReclaim decides when they run;
    - the schedule replans within seconds after a write, so call `get_calendar` to see placements;
    - every time is in the user's `settings.timezone`, and input without an offset is read as wall time there;
    - durations are in minutes;
    - priorities are critical/high/medium/low.
- `endpoint.ts`: `registerMcpEndpoint(scope, deps, config)`:
  - `POST /mcp` (behind `makeMcpAuth`) builds a new `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` and a new `createMcpServer` **per request**. The SDK throws if a stateless transport is reused.
  - It calls `await server.connect(transport)`, then `reply.hijack()`, then `await transport.handleRequest(request.raw, reply.raw, request.body)`. On `reply.raw` `close` it closes both.
  - `GET` and `DELETE /mcp`, after auth → 405 with `Allow: POST`. This is a stateless server with no SSE stream; the decision is recorded here.
  - The SDK imports are `@modelcontextprotocol/sdk/server/mcp.js` and `@modelcontextprotocol/sdk/server/streamableHttp.js`.
- `registry.ts`:
  - `registerTools(server: McpServer, ctx: ToolContext): void`.
  - `defineTool<S extends z.ZodRawShape>(server, name, config: { title: string; description: string; inputSchema: S; annotations: ToolAnnotations }, fn: (input: z.infer<z.ZodObject<S>>) => Promise<unknown>)`. It wraps `fn`: the result becomes `{ content: [{ type: 'text', text: JSON.stringify(result) }] }`, and a thrown error becomes `{ isError: true, content: [{ type: 'text', text: `${code}: ${message}` }] }` via `mapDomainError`. Errors are never thrown to the transport.
  - Test helper `test/mcp/mcp-client.ts`: `callMcp(built, token, method: string, params?: object): Promise<{ status: number; body: any }>` sends JSON-RPC over `app.inject` with `accept: 'application/json, text/event-stream'` and `mcp-protocol-version: '2025-06-18'`. `callTool(built, token, name, args)` is built on it.

- [ ] **Step 1: Write the first test.** `initialize and tools/list work over app.inject (hijack under inject)` uses a token from `issueTokens`. Run it alone first. **If inject cannot drive the hijacked response, switch the helper to `app.listen({ port: 0, host: '127.0.0.1' })` + `fetch`** (pattern: `test/ws-smoke.test.ts`), note it in the helper's header comment, and keep every later test on the helper.
- [ ] **Step 2: Write the rest of the failing tests:**
  - `no bearer → 401 with the exact WWW-Authenticate header`;
  - `it.each` over a web session JWT, an OAuth `st` state JWT and an `mt` tx JWT: `%s on /mcp → 401 with WWW-Authenticate`;
  - `an expired token, a revoked grant and a token for another resource → 401`;
  - `an MCP access token on GET /tasks → 401, and on the WS handshake the socket closes with 1008`;
  - `more than 30 bearer failures a minute → 429 for further bad tokens, while a valid token still gets 200`;
  - `IP allowlist: with MCP_CLIENT_IP_HEADER set, an outside IP → 403 on /mcp and /oauth/token, never on /oauth/authorize; unset → not applied`;
  - `lastUsedAt is touched at most once a minute`;
  - `GET /mcp → 405`;
  - `initialize returns the instructions (auto-schedules, get_calendar, timezone)`.
- [ ] **Step 3: Run** the tests. Expected: FAIL.
- [ ] **Step 4: Implement it.**
- [ ] **Step 5: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 6: Commit** with `git commit -m "feat(server): /mcp Streamable HTTP endpoint behind opaque bearer tokens"`.

### Task 11: Pure helpers — time, priority labels, board model

**Files:**
- Create: `packages/server/src/mcp/time.ts`, `mcp/priority.ts`, `mcp/board.ts`
- Test: `packages/server/test/mcp/time.test.ts`, `priority.test.ts`, `board.test.ts` (new)

**Interfaces:**
- Consumes: `BadRequestError` (Task 3).
- `time.ts`:
  - `type DateOnly = 'endOfDay' | 'startOfDay' | 'reject'`.
  - `parseUserTime(input: string, zone: string, dateOnly: DateOnly): number`:
    - `/^\d{4}-\d{2}-\d{2}$/` with `endOfDay` gives 23:59 local, and with `startOfDay` gives 00:00;
    - with `reject`, a date-only input throws;
    - otherwise it parses with `DateTime.fromISO(input, { zone })`, where an explicit offset wins;
    - an invalid input → `BadRequestError` naming the input.
  - `interface TimeView { iso: string; label: string }` and `formatTime(ms: number, zone: string): TimeView`:
    - `iso` is ISO with the offset and no milliseconds;
    - `label` is luxon `'ccc d LLL HH:mm'` with locale `en-US` (for example, "Fri 27 Nov 14:00").
- `priority.ts`:
  - `type PriorityLabel = 'critical'|'high'|'medium'|'low'`.
  - `priorityLabel(p: number): PriorityLabel` (≤1 / 2 / 3 / ≥4) and `labelToPriority(l: PriorityLabel): 1|2|3|4`.
- `board.ts` is a port of `packages/web/src/app/priorities/{priorityBucket,boardDnd}.ts`, with `dueBy` as `Date | null`:
  - `type BoardColumn = PriorityLabel | 'backlog'`.
  - Ported verbatim: `sortBucket`, `insertionSortOrder`, and `taskMovePatch` (the same rendered-index contract; `completed` is not a column here).
  - `boardColumns(tasks: Task[]): Record<BoardColumn, Task[]>` holds active tasks (pending/scheduled) by bucket and backlog tasks by status, each sorted with `sortBucket`.
  - `boardPosition(columns, taskId): { column: BoardColumn; position: number } | null`, where `position` is 1-based.
  - `type BoardTarget = { position: number } | { before: string } | { after: string }`.
  - `planBoardMove(columns, task: Task, to: BoardColumn, target: BoardTarget): { sortOrder: number; priority?: number; status?: 'pending'|'backlog' } | null`:
    - `position` is the 1-based slot after the move, clamped to `[1, n+1]`;
    - `before`/`after` must name another task in `to`, else `BadRequestError`;
    - it converts to `taskMovePatch`'s rendered index and returns its patch;
    - `null` means the task is already in that column at that slot (no-op);
    - an archived task → `BadRequestError`; a completed task is reactivated (`status: 'pending'`), exactly as `taskMovePatch` does.

- [ ] **Step 1: Write the failing tests.**
  - `time.test.ts`, with zone `America/New_York`:
    - `offsetless ISO is wall time in the zone`: `2026-11-27T14:00` → `Date.parse('2026-11-27T19:00:00Z')`;
    - `an explicit offset wins`;
    - `date-only dueBy → 23:59 local`;
    - `date-only notBefore → 00:00 local`;
    - `date-only start is rejected`;
    - `nonexistent DST wall time resolves forward` (Review Focus 2): `2026-03-08T02:30` gives a `formatTime(...).iso` that starts with `2026-03-08T03:30-04:00`;
    - `garbage → BadRequestError`;
    - `formatTime label "Fri 27 Nov 14:00"`.
  - `priority.test.ts`: `it.each` over the mapping in both directions, including 0 → critical and 7 → low.
  - `board.test.ts`:
    - copy the `taskMovePatch` describe block from `boardDnd.test.ts` **verbatim**, with the same inputs and expected payloads, minus the completed-column case;
    - port each "board drop → PATCH" fixture to `planBoardMove` on the same board:
      - `l1 → critical {position:2}` gives `{ priority: 1, sortOrder: 1 }`;
      - `c before a` gives `{ sortOrder: 0 }`;
      - `a after c` gives `{ sortOrder: 4 }`;
      - `a → low {position:99}` gives `{ priority: 4, sortOrder: 8 }`;
      - `l1 → backlog {position:1}` gives `{ status: 'backlog', sortOrder: 0 }`;
    - `a → high {position:1}` is null (no-op);
    - `before itself → BadRequestError`;
    - `completed task → critical reactivates`;
    - `boardPosition is 1-based in sortBucket order`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP time, priority and board helpers (board ported from the web with its fixtures)"`.

### Task 12: Read tools — `list_tasks`, `get_task`, `get_calendar`

**Files:**
- Create: `packages/server/src/mcp/views.ts`, `mcp/tools/read.ts`; Modify: `mcp/tools/registry.ts`
- Test: `packages/server/test/mcp/read-tools.test.ts` (new)

**Interfaces:**
- Consumes: Task 11 helpers, `withSpent` (Task 2), `computeDesiredSchedule` and `isDiscardableUnstarted` (core), `defineTool`/`callTool` (Task 10).
- `views.ts`:
  - `BlockView = { id; kind: 'task'|'habit'; taskId: string|null; habitId: string|null; title; start: TimeView; end: TimeView; pinned: boolean; started: boolean }`.
  - `TaskView = { id; title; priority: PriorityLabel; status; durationMinutes; spentMinutes; leftMinutes; dueBy: TimeView|null; notBefore: TimeView|null; category: { id; name }|null; subtasks: { id; title; done }[]; board: { column: BoardColumn; position: number }|null; nextBlock: BlockView|null }`. Minutes are rounded, and `leftMinutes` is at least 0.
  - `toBlockView(b, zone)` and `toTaskView(task, spentMs, zone, categories, board, nextBlock)`.
- `read.ts`, every function taking `(ctx: ToolContext, input)`:
  - `listTasks(ctx, { status?: 'active'|'backlog'|'completed'|'all'; limit?: number })` returns `{ tasks: TaskView[]; truncated: boolean }`:
    - `active` means pending plus scheduled, and is the default;
    - `limit` is at most 200, which is also the default;
    - it reads repos directly: **no purge**.
  - `getTask(ctx, { taskId })` returns `{ task: TaskView; upcomingBlocks: BlockView[] }`, where the upcoming blocks run from now to the horizon. An unknown task → `NotFoundError`.
  - `getCalendar(ctx, { from?: string; to?: string })` returns `{ from: TimeView; to: TimeView; items: Array<BlockView | { kind: 'event'|'blocked'; id; title; start; end; source }>; unscheduled: Array<{ taskId?: string; habitId?: string; title: string; missingMinutes: number }> }`:
    - the default range is today's 00:00 in the zone to +7 d;
    - `from`/`to` are parsed with `startOfDay`;
    - `to ≤ from` or a span over 31 d → `BadRequestError`;
    - items are sorted by start;
    - in manual mode, blocks for which `isDiscardableUnstarted(b, now, settings.requireStartSince)` holds are **filtered out, not deleted**;
    - `unscheduled` comes from `computeDesiredSchedule(deps.repos, userId, now).unscheduled`.
  - The zone is `settings.timezone`. With no settings, every read tool fails with `SettingsRequiredError` (`settings_required`) before doing any other work. That is the one rule; there is no partial result.
- Annotations for all three: `{ readOnlyHint: true, openWorldHint: false }`.

- [ ] **Step 1: Write the failing tests** (via `callTool` where noted; the others call the functions directly with `serviceContext`):
  - `list_tasks: active tasks with priority label, minutes, board position and next stored block` (via `callTool`);
  - `list_tasks never purges` (the `purgeCompletedBefore` spy is not called);
  - `list_tasks caps at 200 and reports truncated` (Review Focus 4: 205 seeded tasks → 200 returned and `truncated: true`);
  - `get_task: another user's task → isError not_found`;
  - `get_task lists upcoming blocks`;
  - `get_calendar default range is local today 00:00 to +7 d in settings.timezone` (`America/New_York`);
  - `get_calendar in manual mode filters discardable un-started past blocks without deleting them` (the `scheduledBlocks.delete` spy is not called);
  - `get_calendar includes unscheduled warnings; without settings → error settings_required`;
  - `get_calendar rejects an inverted or over-31-day range` (Review Focus 5);
  - `all three are listed with readOnlyHint true and openWorldHint false` (`tools/list`).
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP read tools list_tasks, get_task, get_calendar (no purge, no sweep)"`.

### Task 13: Task and subtask write tools

**Files:**
- Create: `packages/server/src/mcp/tools/tasks.ts`; Modify: `mcp/tools/registry.ts`
- Test: `packages/server/test/mcp/task-tools.test.ts` (new)

**Interfaces:**
- Consumes: the task and subtask services (Task 2), `parseUserTime`/`labelToPriority`/`toTaskView` (Tasks 11–12), and `lockProbe`.
- Produces:
  - `awaitReplan(replan: Promise<void>, ms: number): Promise<boolean>` returns true if the replan settled within `ms`. It lives in `mcp/tools/tasks.ts` and is exported for Task 15.
  - `placementFor(ctx, taskId): Promise<BlockView[]>`: the task's blocks from now to the horizon.
  - The write result is `{ task: TaskView; placement: { replanned: boolean; blocks: BlockView[] } }`. Every write awaits `awaitReplan(result.replan, ctx.replanWaitMs)` **after** the service returns, so the lock has already been released.
- Tools:
  - `create_task({ title, durationMinutes, priority?, dueBy?, notBefore?, category?, split?, minChunkMinutes?, maxChunkMinutes? })`:
    - `durationMinutes` is an int from 1 to 10 080;
    - priority defaults to `low`, which is 4;
    - `dueBy` is parsed with `endOfDay` (omitted means null), and `notBefore` with `startOfDay`;
    - `category` matches a name case-insensitively or an id; unknown → `NotFoundError`;
    - `split` defaults to true, giving `settings.defaultMinChunkMs/defaultMaxChunkMs` unless the minute overrides are given; `false` gives min = max = duration;
    - it calls the `createTask` service.
  - `update_task({ taskId, title?, durationMinutes?, priority?, dueBy?: string|null, notBefore?: string|null, category?: string|null, minChunkMinutes?, maxChunkMinutes?, status?: 'pending'|'backlog'|'completed' })` calls `updateTask`, where null clears the field.
    - It follows the web drawer (`withDuration` in `packages/web/src/app/tasks/taskForm.ts`): when the stored task is unsplit (`minChunkMs === maxChunkMs === durationMs`) and the call changes `durationMinutes` without chunk overrides, the chunks follow, so min = max = the new duration.
  - `complete_task({ taskId })` calls `updateTask(..., { status: 'completed' })`.
  - `delete_task({ taskId })` calls `deleteTask` and returns `{ deleted: true }`. It does **not** touch Google; that is a known out-of-scope bug.
  - `add_subtask({ taskId, title })`, `update_subtask({ subtaskId, title?, done? })` (at least one of the two) and `delete_subtask({ subtaskId })` → `{ deleted: true }`. These call the subtask services and never replan.
- Annotations:
  - `create_task` and `add_subtask`: `{ destructiveHint: false, openWorldHint: false }`;
  - `update_task`, `complete_task` and `update_subtask`: `{ destructiveHint: false, idempotentHint: true, openWorldHint: false }`;
  - `delete_task` and `delete_subtask`: `{ destructiveHint: true, openWorldHint: false }`.

- [ ] **Step 1: Write the failing tests:**
  - `create_task maps minutes and defaults priority to 4; split true uses settings chunks; split false sets min = max = duration`;
  - `create_task resolves a category by name or id; unknown → not_found`;
  - `create_task: dueBy omitted → null; date-only → 23:59 local in settings.timezone`;
  - `update_task: null clears dueBy, notBefore and category`;
  - `update_task durationMinutes on an unsplit task moves both chunks with it; on a split task the chunks are kept`;
  - `update_task status completed sets completedAt and ends a running piece under the lock; the replan runs outside it` (`lockProbe`, `heldAtReplan` `[0]`);
  - `complete_task behaves like PATCH status completed`;
  - `a write awaits the replan and reports placement; a replan slower than replanWaitMs still succeeds with replanned false`;
  - `delete_task → { deleted: true }, task.changed emitted, deleteEvent never called`;
  - `subtask tools emit task.changed and never replan`;
  - `another user's task or subtask → not_found`;
  - `annotations per the table`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP task and subtask write tools over the shared services"`.

### Task 14: `move_task_on_board`

**Files:**
- Create: `packages/server/src/mcp/tools/board.ts`; Modify: `mcp/tools/registry.ts`
- Test: `packages/server/test/mcp/board-tool.test.ts` (new)

**Interfaces:**
- Consumes: `boardColumns`/`planBoardMove`/`boardPosition` (Task 11), `updateTask` (Task 2), `awaitReplan`/`placementFor` (Task 13).
- Produces `move_task_on_board({ taskId, column: BoardColumn, position?: number, before?: string, after?: string })`. Exactly one of `position`, `before` or `after` is allowed; none means "append".
  - It reads every task and builds `boardColumns`, then calls `planBoardMove`.
  - `null` means no write and no replan. It returns `{ task, column, order, moved: false }`.
  - Otherwise it calls `updateTask(ctx, userId, taskId, patch)`. That is the `PATCH /tasks/:id` path, including the `endTaskRunningPieces` lock on backlog.
  - It returns `{ task: TaskView; column; order: Array<{ id; title }>; moved: true; placement }`.
  - Annotations: `{ destructiveHint: false, idempotentHint: true, openWorldHint: false }`.

- [ ] **Step 1: Write the failing tests:**
  - `reorders within a column with before/after and writes only sortOrder`;
  - `moving to another column sets the priority label's number`;
  - `to backlog sets status backlog and ends a running piece under the lock; the replan runs outside it` (`lockProbe`);
  - `a no-op move writes nothing and never replans` (the `tasks.update` spy is not called; `reconcileCalls` is empty);
  - `position is clamped`;
  - `two of position, before and after → bad_request`.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP move_task_on_board through the PATCH /tasks path"`.

### Task 15: Block tools — `pin_task`, `move_block`, `unpin_block`

**Files:**
- Create: `packages/server/src/mcp/tools/blocks.ts`; Modify: `mcp/tools/registry.ts`
- Test: `packages/server/test/mcp/block-tools.test.ts` (new)

**Interfaces:**
- Consumes: `createPinnedBlock`/`updateBlock`/`BadRequestError` (Task 3), `parseUserTime` (Task 11), `toBlockView` (Task 12), `awaitReplan` (Task 13), `computeSpentMs` (core).
- Produces:
  - `pin_task({ taskId, start, durationMinutes? })`:
    - `start` is parsed with `reject` (date-only input is not allowed);
    - when `durationMinutes` is omitted, it uses `max(15 min, durationMs − spentMs)`, computed unlocked; if remaining ≤ 0, it fails with `BadRequestError('… has no time left — pass durationMinutes explicitly')`;
    - it calls `createPinnedBlock` with a `check` that, on the fresh task read under the lock, rejects `completed` and `archived` and rejects `start < now`;
    - it returns `{ block: BlockView; placement }`.
  - `move_block({ blockId, start, end? })` calls `updateBlock` with a **patch function**, run on the row re-read under the lock:
    - a non-task block → `BadRequestError('Only task blocks can be moved')`;
    - `end` defaults to the start plus the row's current length;
    - `end ≤ start` or `end ≤ now` → `BadRequestError`;
    - it always returns `{ startsAt, endsAt, pinned: true }`.
  - `unpin_block({ blockId })` calls `updateBlock` with a patch function:
    - a non-task block or a Started block (`startedAt != null`) → `BadRequestError`;
    - otherwise the patch is `{ pinned: false }`;
    - it returns `{ mode: 'removed' | 'unpinned', placement }`, depending on `result.kind`.
  - Any `NotFoundError` for a block becomes `NotFoundError('Block <id> not found — a replan may have moved or replaced it; call get_calendar for the current blocks')`.
  - Annotations:
    - `pin_task`: `{ destructiveHint: false, openWorldHint: false }`;
    - `move_block` and `unpin_block`: `{ destructiveHint: false, idempotentHint: true, openWorldHint: false }`.

- [ ] **Step 1: Write the failing tests:**
  - `pin_task defaults to the remaining time with a 15-minute floor`;
  - `pin_task with no time left and no durationMinutes → bad_request asking for durationMinutes`;
  - `it.each` over a start in the past, a completed task and an archived task: `pin_task rejects %s`;
  - `pin_task: the task completed while the call waited for the lock → rejected, nothing created`;
  - `move_block keeps the length when end is omitted and pins the block (drag-commit shape)`;
  - `move_block rejects a habit block, end ≤ start and end ≤ now`;
  - `move_block on a block a replan removed while waiting → error naming get_calendar` (Review Focus 3: hold the lock with a gate, delete the row, release);
  - `unpin_block: an unkeyed, not-begun block → mode removed (row and event gone); a keyed block → mode unpinned`;
  - `unpin_block rejects a Started block and a habit block`;
  - `every block tool calls afterMutation only after the lock is released` (`lockProbe`).
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Verify** with the build, the tests and the typecheck: green.
- [ ] **Step 5: Commit** with `git commit -m "feat(server): MCP block tools pin_task, move_block, unpin_block under the user lock"`.

### Task 16: Settings → Connected apps (API + web)

**Files:**
- Create: `packages/server/src/connected-apps-routes.ts`; Modify: `packages/server/src/app.ts` (register it always)
- Test: `packages/server/test/connected-apps.test.ts` (new)
- Modify: `packages/web/src/api/types.ts`, `client.ts`, `queries.ts`; Create: `packages/web/src/app/settings/ConnectedAppsSection.tsx` (+ `.test.tsx`); Modify: `packages/web/src/app/pages/Settings.tsx`, `packages/web/vite.config.ts`, `docker/Caddyfile` (add `/auth/connected-apps*` to `@api`)

**Interfaces:**
- Consumes: `listActiveGrants`/`revokeGrantForUser` (Task 5), `issueTokens`/`callMcp` (Tasks 9–10).
- Produces:
  - `GET /auth/connected-apps` (web session guard) → `Array<{ id: string; clientName: string; clientHost: string; createdAt: string; lastUsedAt: string | null }>`. `clientHost` is the `URL` host of `clientId`, or the raw `clientId` for a static client.
  - `DELETE /auth/connected-apps/:id` → 204, or 404 for an unknown or another user's grant.
  - Web: `ConnectedApp` (the type above), `ApiClient.listConnectedApps()`, `ApiClient.revokeConnectedApp(id)`, `useConnectedAppsQuery()` (key `['connectedApps']`) and `useRevokeConnectedAppMutation()`, which invalidates that key.
  - `ConnectedAppsSection` (`data-testid="connected-apps-section"`, with a `glass` panel styled like `AccountSection`):
    - its caption is "Connected apps";
    - its empty state reads "No apps are connected. Add NotReclaim as a custom connector in Claude to connect one.";
    - each row shows the client name, the host, "Connected <date>" and "Last used <date|never>", with a Revoke button;
    - Revoke opens an inline confirm, "Revoke access for <name>? It stops working immediately.", with Revoke and Cancel.
    - It is rendered after `<AccountSection />` in `Settings.tsx`'s two-column grid.

- [ ] **Step 1: Write the failing server tests:**
  - `lists only the caller's non-revoked grants`;
  - `DELETE revokes, and that grant's access token is rejected on /mcp at once` (spec: "Revoke kills its access token immediately");
  - `another user's grant → 404`;
  - `an MCP access token cannot call these routes (401)`.
- [ ] **Step 2: Write the failing web tests** in `ConnectedAppsSection.test.tsx`:
  - `shows the empty state`;
  - `lists the client name, host, and connected and last-used dates`;
  - `Revoke asks for confirmation, then calls revokeConnectedApp and refetches`;
  - `Cancel revokes nothing`.
  - In `client.test.ts`, add `listConnectedApps GETs /auth/connected-apps` and `revokeConnectedApp DELETEs /auth/connected-apps/:id`.
- [ ] **Step 3: Run** `npm test -w @notreclaim/server -- test/connected-apps.test.ts` and `npm test -w @notreclaim/web -- src/app/settings/ConnectedAppsSection.test.tsx`. Expected: FAIL.
- [ ] **Step 4: Implement it**, including the Vite proxy entry `'/auth/connected-apps': API` and the Caddy `@api` path `/auth/connected-apps*` (these paths sit under `/auth/`, never `/oauth/`).
- [ ] **Step 5: Verify.** Run `npm run build && npm test && npm run typecheck -w @notreclaim/server`: green. Then do a **live check**:
  - restart Vite, run the API from `dist` with `.env.run`, and log in with `seed-dev.mjs`;
  - navigate client-side from `/` to Settings;
  - the section shows its empty state in both themes, at 1440 px and 390 px.
- [ ] **Step 6: Commit** with `git commit -m "feat: Settings → Connected apps lists and revokes MCP grants"`.

### Task 17: Ingress, deploy docs and local live verification

**Files:**
- Modify: `docker-compose.yml`, `docker/Caddyfile`, `.env.example`
- Create: `docker/tailscale-mcp/serve.json`, `docs/deploy/mcp-connector.md`
- Modify: `docs/deploy/tailscale.md` (one link line to the new doc)

**Interfaces:**
- Consumes: the whole feature.
- `docker-compose.yml` changes:
  - **`server.environment`** adds `MCP_PUBLIC_URL: ${MCP_PUBLIC_URL:-}`, plus `MCP_ALLOWED_CLIENT_HOSTS`, `MCP_ALLOWED_REDIRECT_URIS`, `MCP_STATIC_CLIENT_ID`, `MCP_CLIENT_IP_HEADER` and `MCP_IP_ALLOWLIST` in the same form. Empty values mean unset (Task 4).
  - **`caddy`** gains `expose: ["8081"]`. Its host `ports` stay `127.0.0.1:8080` only, so `:8081` is never published.
  - **`mcp-ingress`** is a new service:
    - it runs `image: tailscale/tailscale:v1.104.7` with `profiles: ["mcp"]`, so it runs only when `.env` has `COMPOSE_PROFILES=mcp`;
    - its environment is `TS_AUTHKEY=${TS_AUTHKEY_MCP}`, `TS_HOSTNAME=notreclaim-mcp`, `TS_USERSPACE=true`, `TS_STATE_DIR=/var/lib/tailscale` and `TS_SERVE_CONFIG=/config/serve.json`;
    - it mounts the volumes `mcp-ts-state:/var/lib/tailscale` and `./docker/tailscale-mcp:/config:ro`;
    - it `depends_on: [caddy]` and uses `restart: unless-stopped`.
- `serve.json`: `{ "TCP": { "443": { "HTTPS": true } }, "Web": { "${TS_CERT_DOMAIN}:443": { "Handlers": { "/": { "Proxy": "http://caddy:8081" } } } }, "AllowFunnel": { "${TS_CERT_DOMAIN}:443": true } }`.
- Caddy gets a new site, `:8081`. It defines `@public path` with exactly the 8 `PUBLIC_PATHS`, then:
  - `handle @public { reverse_proxy server:3000 { header_up X-NotReclaim-Surface public } }`;
  - `handle { respond 404 }`.
  - Comment: "reachable only from mcp-ingress; keep in sync with packages/server/src/mcp/host-gate.ts PUBLIC_PATHS".
- `.env.example` adds a commented `# --- MCP connector (optional) ---` block: `COMPOSE_PROFILES=mcp`, `TS_AUTHKEY_MCP=`, `MCP_PUBLIC_URL=https://notreclaim-mcp.<tailnet>.ts.net`, and the other `MCP_*` variables with their defaults described.
- `docs/deploy/mcp-connector.md` gives the spec's "Owner one-time setup" steps 1–6, with these additions:
  - the exact Tailscale policy snippet: `tagOwners` `tag:mcp`, `nodeAttrs` `{ target: ["tag:mcp"], attr: ["funnel"] }`, and **no** grant or ACL rule with `tag:mcp` as source;
  - the Google redirect URI to add;
  - the off-tailnet curl matrix: the AS metadata URL → 200 JSON; `/tasks`, `/` and `/settings` → 404; `POST /mcp` without a token → 401 with `WWW-Authenticate`;
  - a "Client IP" section: how to read the logged headers, and when to set `MCP_CLIENT_IP_HEADER`;
  - "Open question 2": log the first real `client_id` and pin `MCP_ALLOWED_CLIENT_HOSTS`. If Claude never sends a CIMD URL, set `MCP_STATIC_CLIENT_ID` and enter the same id in the connector's Advanced settings;
  - Revoke: Settings → Connected apps;
  - Troubleshooting:
    - a 401 loop after a lost refresh response means the grant was revoked by reuse detection, so reconnect;
    - a "not linked" error means linking Google in the tailnet app first.

- [ ] **Step 1: Write the config.** Then run `docker compose config -q` (only if `docker` exists on this machine; otherwise say so in the report) and `caddy validate --config docker/Caddyfile --adapter caddyfile`, using `docker run --rm -v $PWD/docker:/d caddy:2 caddy validate --config /d/Caddyfile` if no local `caddy` exists. Expected: no errors. If neither tool is available, record that the config is unvalidated.
- [ ] **Step 2: Write `docs/deploy/mcp-connector.md`.**
- [ ] **Step 3: Local live verification with MCP Inspector.** Its results go in the task report, not into a commit. Steps (a)–(c) apply to both paths below.
  - **(a) Prerequisites:**
    - Postgres is running, the migrations are deployed, and `npm run build` has run;
    - start the API with `.env.run` plus `MCP_PUBLIC_URL=http://127.0.0.1:3000`, `MCP_STATIC_CLIENT_ID=inspector-local` and `MCP_ALLOWED_REDIRECT_URIS=<the Inspector's OAuth callback URL(s), read from its auth panel, typically http://localhost:6274/oauth/callback>`;
    - leave `MCP_CLIENT_IP_HEADER` unset (no IP allowlist).
    - Use `127.0.0.1`, not `localhost`: the host gate matches `127.0.0.1:3000` only, so Vite's proxied `localhost` traffic and the web app keep working.
    - On http the tx cookie is `nr_mcp_tx` without `Secure`, so any browser works.
  - **(b) Curl checks:**
    - `curl -s http://127.0.0.1:3000/.well-known/oauth-authorization-server` → JSON with `"client_id_metadata_document_supported":true`;
    - `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/tasks` → `404`;
    - the same against `http://localhost:3000/tasks` → `401`;
    - `curl -si -X POST http://127.0.0.1:3000/mcp` → `401` plus the `WWW-Authenticate` header.
  - **(c)** Run `npx -y @modelcontextprotocol/inspector@2.15.0` with the Streamable HTTP transport and the URL `http://127.0.0.1:3000/mcp`.
  - **Path A (full OAuth).** This needs real Google credentials in `.env.run`, the redirect URI `http://127.0.0.1:3000/oauth/google/callback` registered on that Google client, and a local user whose Google id is linked (link it from the web app's Settings first). Set the Inspector's client ID to `inspector-local` and walk discovery → authorize → Google → consent → token.
  - **Path B (no Google: tools only).**
    - In the scratchpad, never in the repo, write a one-off script that imports `createOAuthRepository` and `prisma` from `packages/db/dist`. It creates a grant plus an access token (`nra_…`, stored hashed, `resource = http://127.0.0.1:3000/mcp`) for the `seed-dev.mjs` demo user, and prints the token.
    - In the Inspector, set the header `Authorization: Bearer <token>`.
  - **Both paths:**
    - Call every tool once: list, get_task, get_calendar, create, update, complete, add/update/delete subtask, move_task_on_board, pin, move, unpin, delete.
    - With the planner open in Vite, the block changes appear live.
    - Revoke the grant in Settings → Connected apps; the next Inspector call → 401.
    - Record which path ran and every anomaly.
- [ ] **Step 4: Verify** the suite once more with `npm run build && npm test`: green.
- [ ] **Step 5: Commit** with `git add docker-compose.yml docker/Caddyfile docker/tailscale-mcp/serve.json .env.example docs/deploy/mcp-connector.md docs/deploy/tailscale.md` and `git commit -m "feat(deploy): MCP ingress sidecar on Funnel, Caddy MCP site and owner setup guide"`.

**Owner steps after deploy** (not automated; listed in `docs/deploy/mcp-connector.md`):
1. Run the off-tailnet curl matrix against `https://notreclaim-mcp.<tailnet>.ts.net`, and record the headers and client IP the server logs (spec live check 2).
2. Add the custom connector in claude.ai and enable it for Duet.
3. Have Duet list, create, pin, move, unpin and reorder. The open planner should update live.
4. Revoke in Settings. Duet should get a 401 and be prompted to reconnect (spec live check 3).

---

## Self-review (done while writing)

- **Spec coverage.**
  - Ingress and allowlist: Tasks 7 and 17. Metadata: Task 7. Authorize, CIMD and consent: Task 8. Token: Task 9. Token model: Task 5.
  - `/mcp` auth and cross-surface checks: Tasks 4 and 10. Tools: Tasks 12–15. Unpin fix: Task 1. Connected apps: Task 16. Config: Tasks 4 and 17.
  - Page headers: Task 8. Rate limits: Tasks 7 and 10. Secrets kept out of logs: Task 7.
  - Live checks 1–3: Task 17 and the owner steps. Open question 2 fallback: `MCP_STATIC_CLIENT_ID` (Tasks 4, 8, 17).
  - `/oauth/revoke` was deliberately not built (spec: "if built").
- **Type consistency.** These names are used identically in every task that consumes them: `ServiceContext`, `ToolContext`, `UpdateBlockResult.kind`, `BoardColumn`, `TimeView`, `awaitReplan`, `lockProbe`, `issueTokens` and `callTool`.
- **Review Focus.** Each of the five items has a named test in its owning task (8, 11, 15, 12, 12).
- **Lock rule.** It is asserted with `lockProbe` in Tasks 2, 3, 13, 14 and 15, and in Task 1 inline.
