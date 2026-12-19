# NotReclaim — MCP connector for Claude Duet

**Date:** 2026-11-27 · **Status:** approved design (owner), 2026-11-27. Branch `feat/mcp-connector`.

**See also:** [`2026-11-27-mcp-connector-decisions.md`](2026-11-27-mcp-connector-decisions.md) records where the shipped behavior departs from this text, the build rulings, and the follow-ups.

**Branching.** MCP builds on the unmerged tracking chain `fix/b2c-start-exact` (per-user lock
`withUserLock`, `manual-sweep.ts`, `running-pieces.ts`, `AppDeps.replan`), and merges after it.
`feat/mcp-connector` is rebased onto that chain; every code reference below is to the chain's
code.

## Intent & why

The owner wants to drive NotReclaim from **Claude Duet**. Duet is Anthropic's cloud agent: it
runs in Anthropic's cloud and reaches tools only through the Claude account's **custom
connectors** (remote MCP servers).

Duet must be able to:
- read tasks and see the calendar;
- create, edit and delete tasks;
- **move** tasks in time: pin one at a time, move a block, or unpin a block back to auto;
- **move** tasks on the Priorities board: change priority, reorder within a priority, or send
  to backlog.

The owner's words: **"I want it to be secure."** The owner signs in with **Google**. The owner
accepts that the MCP endpoint is publicly reachable; the rest of the app stays
**tailnet-only**.

## Goals / Non-goals / Anti-goals

**Goals**
- A remote MCP server (Streamable HTTP + OAuth) that claude.ai accepts as a custom connector.
- Tools run the same validation, ownership checks, per-user lock, replan and WS fan-out as the
  HTTP routes. An MCP write behaves like a web write, and an open planner updates live.
- Each grant can be revoked from Settings, with immediate effect.

**Non-goals** (easy to add later)
- Habit, settings, category and calendar-event writes.
- Start/Stop time tracking.
- Dynamic Client Registration (DCR).
- Signup through MCP.
- Any client other than claude.ai.

**Anti-goals**
- Anything public beyond the enumerated MCP/OAuth paths.
- Tokens that work across surfaces: an MCP token accepted as a web/WS session, or a web JWT
  accepted on `/mcp`.
- A password form on the public host.
- MCP creating, linking or modifying users, including overwriting the stored Google refresh
  token.

## Constraints

**Claude connectors** (Anthropic docs: claude.com/docs/connectors/building, /authentication;
support article 11175166):
- **Transport.** Streamable HTTP at public HTTPS **:443**.
- **Limits.** Results ≈150k chars; calls time out at 240 s; no sampling or subscriptions.
- **OAuth basics.** PKCE S256, always.
- **Client identity.**
  - Claude uses **CIMD** ("Claude's published identity") only when the AS metadata has
    `client_id_metadata_document_supported: true` **and** `"none"` in
    `token_endpoint_auth_methods_supported`.
  - Otherwise it falls back to DCR. We don't offer DCR, so the connection fails closed.
- **Redirect URI.** Exactly `https://claude.ai/api/mcp/auth_callback`.
- **Discovery.**
  - RFC 9728: a 401 carries `WWW-Authenticate: Bearer resource_metadata="…"`.
  - `resource` must equal the MCP URL including its path.
  - Only the first `authorization_servers` entry is used.
  - The AS serves RFC 8414 metadata.
- **Auth spec versions.** 2025-03-26, 2025-06-18 and 2025-11-25.
- **Token endpoint.**
  - Requests are form-urlencoded, with a 10 s timeout (30 s for refresh).
  - A failed refresh returns `invalid_grant`.
  - Refresh tokens rotate.
- **Anthropic egress.** `160.79.104.0/21` (the connector docs' range). The Claude API IP page
  also lists `153.61.208.0/20`; it is not used here.

**Deploy today**
- `docker-compose.yml` runs `db`, `server` (`expose: 3000`) and `caddy`. Caddy listens on
  `127.0.0.1:8080`, and the host runs `tailscale serve --bg 8080`, which is tailnet-only
  (`docs/deploy/tailscale.md`).
- `docker/Caddyfile` proxies an explicit `@api` path list. `/tasks`, `/habits` and `/settings`
  go to the server only for non-HTML requests; everything else is the SPA.
- The host is a Proxmox LXC/VM (`docs/deploy/proxmox-setup.md`), and `main` auto-deploys.

## Approaches considered

| Axis | Option | Trade-off | Decision |
|---|---|---|---|
| Where MCP runs | **A: inside the Fastify server** | Reuses route validation, `assertOwnCategory`, owner-scoped repos, the in-process `withUserLock`, `afterMutation` → serialised replan (`replan-router.ts`) → WS events. One process. | **Picked** |
| | B: separate service calling the API | It must hold a **30-day web session JWT** (`auth/token.ts`): a long-lived, full-power credential in a second internet-facing process. | Rejected |
| Ingress | **1: second Tailscale node** (compose sidecar, own hostname, Funnel :443, path-allowlisted) | Separates the public surface by host and network. Needs a tagged key and a Funnel ACL. | **Picked** |
| | Funnel on the existing node | Funnel is per node and port, so it would publish the whole app. | Rejected |
| | Cloudflare Tunnel | Needs an owned domain. | Rejected |
| Public sign-in | **Google only** | No password-guessing surface; the owner already uses Google. | **Picked** |
| | Password form | A brute-force target on a public host. | Rejected |

## Risks / findings (from reading the chain's code)

1. **Latent token-confusion hazard.**
   - `sessionUserId` (`packages/server/src/auth/token.ts`) accepts **any** `JWT_SECRET`-signed
     JWT that has a `sub`, with no `aud` or type check.
   - An MCP access token minted as a JWT with that secret would therefore be a valid web and
     WS session.
   - → Use opaque tokens checked against the DB (see Token model).
   - → Harden `sessionUserId` to reject payloads that carry `aud`, `typ` or the new tx claim.
2. **The Google login flow can't be reused.**
   - `getConsentUrl` (`packages/google/src/google-client.ts`) hard-codes offline access,
     `prompt: 'consent'` and the **calendar** scope.
   - `exchangeCode` throws when no refresh token comes back.
   - `exchangeCodeForLink` (`token-service.ts`) returns a refresh token meant for storage.
   - → Add identity-only methods (`openid email`, `prompt=select_account`, `id_token` verified
     against `GOOGLE_CLIENT_ID`) and widen the `AppDeps.google` `Pick` (`app.ts`).
   - The redirect URI is already a per-call argument, so a second callback host is feasible.
3. **The MCP callback must not copy `/auth/google/callback`** (`auth-routes.ts`). That
   handler:
   - links by verified email;
   - calls `link()`, which **overwrites `googleRefreshToken`**;
   - can create users.

   The MCP callback uses `users.findByGoogleId` **only** and ignores `REGISTRATION_MODE`.
4. **Unpinning a manually pinned block orphans it — still holds on the chain.** From reading
   `core/apply.ts`, `core/assemble.ts`, `core/spent.ts` and `google/detect-drift.ts`; not yet
   reproduced. The chain's "orphan" handling in `apply.ts` is about Google events of failed
   writes, not this.
   - `POST /schedule` creates a `{pinned:true}` row with **no `engineKey`**.
   - Pinned rows can also lose their key: `apply.ts` releases it to a reissued placement, and
     `detectDrift` sets `engineKey: null` when it pins a Google-moved block.
   - `applyDesiredSchedule` detaches pinned and frozen (`isFrozenTaskRow`) rows and diffs or
     sweeps only **keyed** unpinned rows; `mirrorPinnedBlocks` pushes only pinned rows.
     `assemble.ts` treats only pinned or frozen rows as busy. `detectDrift` removes a row only
     when its Google event is gone.
   - So after `PATCH {pinned:false}` an unkeyed, not-yet-begun row and its Google event stay
     untouched, and the engine places the task's time again, which double-shows it. In
     automatic tracking it gets worse once its start passes: it becomes a frozen row, so it is
     busy and then counts as spent next to the re-placed piece.
   - The web Unpin (`WeekGrid.tsx` and the drawer in `Planner.tsx`, both `PATCH {pinned:false}`)
     has this bug today, by code reading.
   - → Fixed for web and MCP alike (owner decision, see "Unpin fix").
5. **Some reads write.**
   - `GET /tasks` purges completed tasks older than 30 days.
   - `GET /schedule` in manual mode (`requireStartToTrack`) runs `discardUnstartedPastBlocks`
     (`manual-sweep.ts`), which deletes un-started past task blocks and their Google events
     under the user lock (history from before `requireStartSince` is kept).
   - → MCP read tools read repos directly, so `readOnlyHint` stays true.
6. **Plumbing gaps.**
   - There is no form-urlencoded parser and no cookie plugin (`packages/server/package.json`;
     Fastify v4 parses JSON only).
   - `Fastify()` has no `trustProxy`, so `request.ip` is the proxy hop. **Per-IP rate limits
     and the Anthropic IP allowlist are meaningless until client-IP forwarding through Funnel
     is verified.**
7. **The block routes are loose.**
   - `PATCH /schedule/:id` is a blind `update` under the lock: it accepts habit blocks, and
     checks start < end only when both are sent.
   - `POST /schedule` does not check task status. Past times: the "past-slot block creation
     silently vanishes" bug is fixed (2026-12-18). In manual tracking, `POST` and `PATCH` refuse
     a slot the GET sweep would discard (400, services/blocks.ts `refuseSweptSlot`).
   - → MCP tools validate more strictly, from a fresh read inside the locked section.
8. **The per-user lock (new with the chain).** `AppDeps.withUserLock` (`user-lock.ts`; design in
   `2026-11-25-lost-edits-per-user-lock-design.md`) is an in-process FIFO mutex, **not
   re-entrant**. A replan holds it around compute + apply (`reconcile`/`planLocally` via
   `exclusive`, `server.ts`).
   - Every block route runs its read-modify-write under it. Google token lookups happen
     outside it; `DELETE /schedule/:id` peeks, prefetches the token, re-reads under the lock
     and retries once on `needs-token`.
   - Task routes: `POST` and `DELETE /tasks` take no lock. `PATCH /tasks/:id` takes it through
     `endTaskRunningPieces` when the status becomes completed, backlog or archived (it ends
     the task's running pieces, `running-pieces.ts`).
   - Rule: **never await a replan while holding it** — the replan takes the same lock, so it
     deadlocks.
   - → Every MCP tool that writes blocks (`pin_task`, `move_block`, `unpin_block`) or changes
     a status that leaves the plan (`update_task`, `complete_task`, `move_task_on_board` to
     backlog) runs the same locked section as its route, and calls `afterMutation` only after
     the section returns. A block can vanish while a call waits for the lock (404): the tool
     says so and points to `get_calendar`.
   - `delete_task` inherits the open bug "task deletes orphan Google events" (lost-edits spec);
     not fixed here.

## Design

### Components

```
claude.ai / Duet ──HTTPS :443 (Funnel, public)──▶ [mcp-ingress] tailscale sidecar
   hostname notreclaim-mcp, tag:mcp, userspace; path allowlist, else 404
        └─▶ [server:3000] Fastify: public-host gate → /mcp, /.well-known/*, /oauth/*
Owner browser (public):  /oauth/authorize → Google → /oauth/google/callback → consent
Owner browser (tailnet): Settings → "Connected apps" (list / revoke)
```

### Ingress

- **Sidecar.** A compose service `mcp-ingress` running a pinned `tailscale/tailscale` image
  with:
  - `TS_AUTHKEY` (tagged `tag:mcp`) and `TS_HOSTNAME=notreclaim-mcp`;
  - a state volume and `TS_SERVE_CONFIG` with `AllowFunnel` on `:443`;
  - userspace networking.
- **Tailnet policy.** Grant `tag:mcp` the `funnel` nodeAttr and **no outbound grants**, so the
  public node can't reach the tailnet.
- **The only public paths.**
  - `/mcp`
  - `/.well-known/oauth-protected-resource`
  - `/.well-known/oauth-protected-resource/mcp`
  - `/.well-known/oauth-authorization-server`
  - `/oauth/authorize`, `/oauth/google/callback`, `/oauth/consent`, `/oauth/token`, and
    `/oauth/revoke` if built
- **Two layers enforce the allowlist.**
  1. At ingress.
  2. A server `onRequest` **public-host gate**: when the request's host is the MCP host, any
     other path returns 404. The builder must verify which header carries the public
     hostname after the sidecar/Caddy hop. If the hop rewrites `Host`, the gate is void.
- **Fail closed.** The MCP/OAuth routes are registered **only when `MCP_PUBLIC_URL` is set**.

### OAuth authorization server (in-process)

**Metadata.** Every URL is built from `MCP_PUBLIC_URL`, never from the request `Host`.
- **Protected resource** (served at both `/.well-known/oauth-protected-resource/mcp` and the
  bare path):
  - `resource: "<MCP_PUBLIC_URL>/mcp"`
  - `authorization_servers: ["<MCP_PUBLIC_URL>"]`
  - `bearer_methods_supported: ["header"]`
- **AS metadata:**
  - `issuer`, `authorization_endpoint`, `token_endpoint` (plus `revocation_endpoint` if built);
  - `response_types_supported: ["code"]`;
  - `grant_types_supported: ["authorization_code","refresh_token"]`;
  - `code_challenge_methods_supported: ["S256"]`;
  - `token_endpoint_auth_methods_supported: ["none"]`;
  - `client_id_metadata_document_supported: true`;
  - **no `registration_endpoint`**.

**Flow**

```
1 GET /oauth/authorize ?response_type=code&client_id=<https URL>&redirect_uri
    &code_challenge&code_challenge_method=S256&state&resource&scope
  Validate:
    client_id host ∈ MCP_ALLOWED_CLIENT_HOSTS
    redirect_uri ∈ MCP_ALLOWED_REDIRECT_URIS (exact)
    S256; resource == MCP URL (absent → default)
  Fetch the CIMD: allowlisted host, no redirects, ~5 s timeout, size cap, cached.
  Require doc.client_id == client_id and redirect_uri ∈ doc.redirect_uris; take client_name.
  Any failure → error page; NEVER redirect to an unvalidated URI.
2 Sign a tx token (distinct claim e.g. `mt`, never `sub`; 10 min) holding those params.
  Bind it to a nonce in a __Host- cookie (Secure, HttpOnly, SameSite=Lax).
  302 → Google: identity-only scope, redirect_uri = MCP_PUBLIC_URL/oauth/google/callback,
  state = tx.
3 GET /oauth/google/callback: verify tx + cookie nonce; exchange the code; verify id_token;
  users.findByGoogleId(sub). No match → error page ("link Google in the app first").
4 Consent page (server-rendered HTML, no SPA). It shows:
    client name and host; the NotReclaim account email;
    the access in plain words; Approve / Deny.
  The form carries the tx plus a CSRF token bound to the cookie.
5 POST /oauth/consent:
    Deny    → 302 redirect_uri?error=access_denied&state
    Approve → single-use code (≤60 s; stores challenge, redirect_uri, resource, user,
              client) → 302 redirect_uri?code&state&iss
6 POST /oauth/token  authorization_code:
    mark the code used atomically; verify PKCE, redirect_uri, client_id, resource
    → create the grant row (at exchange, so unredeemed codes leave no phantom
      "connected app") → access + refresh token
    A code presented twice → revoke its grant.
7 POST /oauth/token  refresh_token:
    rotate atomically. A refresh token presented twice → revoke the whole grant.
    Every failure → 400 invalid_grant.
```

- **Page headers.** Consent and error pages send:
  - `CSP: default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' <origins of MCP_ALLOWED_REDIRECT_URIS>`
    (Chrome applies `form-action` to the post-submit redirect);
  - `Cache-Control: no-store`;
  - `Referrer-Policy: no-referrer`.
- **Rate limiting** (approved) on all `/oauth/*` routes: per IP once that is verified, plus a
  global ceiling. Bearer-auth failures on `/mcp` are also counted.

### Token model

| Artifact | Format | TTL (rec.) | Stored |
|---|---|---|---|
| Auth code | 256-bit random | ≤ 60 s, single use | SHA-256 hash, PKCE challenge, redirect_uri, resource, usedAt |
| Access token | opaque 256-bit, prefix `nra_` | 1 h | hash, grantId, resource, expiresAt |
| Refresh token | opaque 256-bit, prefix `nrr_` | 30 d idle, rotated per use | hash, grantId, expiresAt, usedAt |
| Grant | row | until revoked | userId, clientId, clientName, createdAt, lastUsedAt, revokedAt (cascade on User) |

**`/mcp` auth.** Each request:
- hashes the bearer and looks it up;
- checks expiry, `revokedAt == null`, `resource` and that the user exists;
- sets `request.userId`;
- updates `lastUsedAt`, throttled.

A failure returns `401` with
`WWW-Authenticate: Bearer resource_metadata="<MCP_PUBLIC_URL>/.well-known/oauth-protected-resource/mcp", error="invalid_token"`.

**Separation is structural.**
- `/mcp` never calls `jwtVerify`, and web JWTs aren't in the token table.
- `app.authenticate` and the WS `verifySession` accept only JWTs.

Opaque tokens also make Revoke immediate.

### MCP endpoint & conventions

- **Endpoint.** `POST`/`GET`/`DELETE /mcp` behind the bearer check. Tools live in
  `packages/server/src/mcp/`, wired from `buildApp` behind the flag.
- **What the server instructions and tool descriptions must say:**
  - NotReclaim **auto-schedules**: Duet adds or changes tasks, and NotReclaim decides when they
    run;
  - the schedule replans within seconds after a write, so call `get_calendar` to see
    placements;
  - times are in `settings.timezone`.
- **Time input.** ISO 8601. Without an offset, it is read as wall time in `settings.timezone`
  (luxon). A date-only `dueBy` means 23:59 local, matching `taskForm.ts`.
- **Time output.** ISO with offset plus a label ("Fri 28 Nov 14:00"). Durations are in
  minutes.
- **Priority.** Exposed as a label: `critical|high|medium|low` ⇔ `priority ≤1/2/3/≥4`
  (`packages/web/src/app/priorities/priorityBucket.ts`).
- **List caps.** For example 200 items, well under 150k chars.
- **Annotations.** The MCP defaults are `destructiveHint: true` and `openWorldHint: true` for
  non-read-only tools. So every write sets `destructiveHint` explicitly (false except deletes)
  and every tool sets `openWorldHint: false`.

### Tools

Annotations: **R** = readOnlyHint, **D** = destructiveHint, **I** = idempotentHint.

| Tool | Inputs | Output | Maps to |
|---|---|---|---|
| `list_tasks` (R) | `status?: active\|backlog\|completed\|all` (active = pending+scheduled), `limit?` | id, title, priority label, status, duration/spent/left min, dueBy, notBefore, category, subtasks, board position, next stored block | `tasks.listByUser` + `computeSpentMs` (like `attachSpent`, `task-routes.ts`). **No purge.** |
| `get_task` (R) | `taskId` | the above plus the task's upcoming blocks | `tasks.findById` + `scheduledBlocks.listByUserInRange` |
| `get_calendar` (R) | `from?`, `to?` (default: local today 00:00 → +7 d; max ≈31 d) | time-sorted task blocks (`pinned`, `started`), habit blocks, Google/app events, blocked time; `unscheduled` warnings | block and event repos' `listByUserInRange`; warnings from `computeDesiredSchedule(...).unscheduled` (as `/schedule/preview`). **No discard sweep:** rows `discardUnstartedPastBlocks` would delete are filtered with core's `isDiscardableUnstarted`, not deleted. |
| `create_task` | `title`, `durationMinutes`, `priority?` (default low = 4, like the web), `dueBy?` (omitted = no deadline), `notBefore?`, `category?` (name or id), `split?` (default true → `settings.defaultMin/MaxChunkMs`; false → min = max = duration, per `taskForm.ts`), optional chunk minutes | task | `POST /tasks` path (`createTaskSchema`, `assertOwnCategory`, `afterMutation`) |
| `update_task` (I) | `taskId` + any of title, durationMinutes, priority, dueBy/notBefore/category (null clears), chunk minutes, `status?: pending\|backlog\|completed` | task | `PATCH /tasks/:id` path (merged chunk-order check, `completedAt`, `endTaskRunningPieces` under the lock when the status leaves the plan) |
| `complete_task` (I) | `taskId` | task | `PATCH /tasks/:id {status:'completed'}` |
| `delete_task` (D) | `taskId` | `{deleted}` | `DELETE /tasks/:id` path |
| `add_subtask` / `update_subtask` (I) / `delete_subtask` (D) | `taskId`+`title` / `subtaskId`+`title?`+`done?` / `subtaskId` | subtask | `subtask-routes.ts` paths (no replan; `task.changed`) |
| `move_task_on_board` (I) | `taskId`, `column: critical\|high\|medium\|low\|backlog`, `position` (1-based, clamped) or `before`/`after` a taskId | task + new column order | Port of `taskMovePatch` + `insertionSortOrder` + `sortBucket` (`web/.../priorities/boardDnd.ts`, `priorityBucket.ts`) into core/server, tested against `boardDnd.test.ts` fixtures. Columns hold active tasks by bucket; backlog = `status:'backlog'`. Result goes through the `PATCH /tasks/:id` path. A no-op move doesn't write, since every PATCH replans. |
| `pin_task` | `taskId`, `start`, `durationMinutes?` (default: the task's **remaining** time, `durationMs − spentMs`, floor 15 min) | block | `POST /schedule` path (create under `withUserLock`). Rejects `start < now`, completed/archived tasks, and — when `durationMinutes` is omitted — remaining ≤ 0, with a message asking for an explicit `durationMinutes`. The default differs on purpose from the web drag (full `durationMs`, `pinnedBlockTimes` in `scheduleDrop.ts`): an agent pinning "the task" means the rest of it (builder's/orchestrator's call). |
| `move_block` (I) | `blockId`, `start`, `end?` (default: keep length) | block | `PATCH /schedule/:id {startsAt, endsAt, pinned:true}`, exactly a drag commit (`InteractiveBlock.tsx`). Read, check and write in one locked section (like `timerRoute`). **Task blocks only.** Always sends both ends; rejects end ≤ start and end ≤ now. |
| `unpin_block` (I) | `blockId` | `{mode: unpinned\|removed}` | Task blocks only; started blocks rejected. The shared `PATCH /schedule/:id {pinned:false}` path, which includes the Unpin fix below. |

### Unpin fix (web + MCP; owner decision)

In `PATCH /schedule/:id`, when the body sets `pinned:false` and the row, re-read **under the
lock**, is a task block with `engineKey == null`, `startedAt == null` and `startsAt > now`,
delete it with its Google event instead of updating it. Follow the `DELETE /schedule/:id`
pattern (peek, prefetch the token outside the lock, re-read under it, retry once on
`needs-token`), then call `afterMutation` after the lock is released so the engine re-places
the time. Every other unpin stays a plain update: apply reclaims a keyed row, and in automatic
tracking a begun row is frozen history whose finished part is spent time. The builder settles
the response for the deleted case (the web's optimistic update must cope) and **reproduces the
bug with a failing test first**.

### Settings → "Connected apps" (tailnet-only)

- **API.** `GET /auth/connected-apps` lists non-revoked grants: client, host, created, last
  used. `DELETE /auth/connected-apps/:id` revokes the grant and deletes its tokens. Both use
  the web session guard.
- **Paths.** These sit under `/auth/`, never `/oauth/`, so they can't fall into the public
  set. Add them to the Caddy `@api` matcher and the Vite proxy (`packages/web/vite.config.ts`
  lists `/auth/*` routes individually).
- **UI.** A `ConnectedAppsSection` in `packages/web/src/app/settings/`, rendered beside
  `AccountSection` in `pages/Settings.tsx`. Each grant gets Revoke with a confirm step; the
  section has an empty state.

### Config / env

Validated in `packages/server/src/config.ts`:

| Var | Purpose |
|---|---|
| `MCP_PUBLIC_URL` | e.g. `https://notreclaim-mcp.<tailnet>.ts.net`. Unset → feature off. Resource = `…/mcp`; Google callback = `…/oauth/google/callback`. |
| `MCP_ALLOWED_CLIENT_HOSTS` | CIMD host allowlist; default `claude.ai`. |
| `MCP_ALLOWED_REDIRECT_URIS` | Exact allowlist; default `https://claude.ai/api/mcp/auth_callback`. |
| `MCP_IP_ALLOWLIST` | Optional CIDRs for `/mcp` + `/oauth/token`; default `160.79.104.0/21`, active **only** if client-IP forwarding is verified. Never applied to `/oauth/authorize`, `/oauth/google/callback` or `/oauth/consent`, which come from the owner's browser. |
| `TS_AUTHKEY_MCP` | Sidecar auth key (`.env`). |

### Owner one-time setup

Document these steps in `docs/deploy/mcp-connector.md`.

1. **Tailscale admin.**
   - Create a `tag:mcp` auth key.
   - Add a `funnel` nodeAttr for `tag:mcp`, with no outbound ACL.
2. **`.env`.** Set `TS_AUTHKEY_MCP` and `MCP_PUBLIC_URL`, then run `docker compose up -d`.
3. **Google Cloud Console** (same client as `docs/deploy/google-oauth.md`). Add the
   authorized redirect URI `https://notreclaim-mcp.<tailnet>.ts.net/oauth/google/callback`.
4. **Off-tailnet check.**
   - The AS metadata URL returns JSON.
   - `/tasks` and `/` return 404.
5. **claude.ai.** Go to Settings → Connectors → Add custom connector.
   - URL: `https://notreclaim-mcp.<tailnet>.ts.net/mcp`.
   - Leave Advanced empty (unless the open question 2 fallback is needed).
   - Connect → Google → Approve.
   - Enable the connector for Duet.
6. **Confirm** the grant shows under Settings → Connected apps.

## Security threat model

| Threat | Mitigation |
|---|---|
| Internet reaches the full app | Path allowlist at ingress + server host gate; separate node; `tag:mcp` has no tailnet egress |
| Stranger obtains a token | Only an existing user with a **linked Google id** can finish sign-in; no password; no signup |
| Rogue client, open redirect, or SSRF via `client_id` | CIMD from allowlisted hosts only; exact redirect allowlist; no DCR |
| Code interception / replay | PKCE S256, ≤60 s single-use code, reuse revokes the grant |
| Refresh-token theft | Rotation, hashed at rest, reuse revokes the grant; Revoke in Settings |
| Cross-surface token use | Opaque DB tokens vs JWT sessions; hardened `sessionUserId`; tested both ways |
| Connect-CSRF (owner lured into approving an attacker's authorize link) | Explicit consent naming client and account, never auto-approved, `select_account`; tx bound to the starting browser by cookie |
| Clickjacking | `frame-ancestors 'none'` |
| Brute force / DoS | Rate limits; 256-bit secrets |
| Google calendar grant clobbered | No `link()`, no offline access in the MCP flow |
| Prompt-injected agent abuse | Scope limited to tasks and schedule; Revoke |
| Secrets in logs | Never log tokens or codes, or `/oauth/*` callback query strings |

## Testing & verification

**OAuth** (`app.inject`, mocked repos and Google; DB integration tests for the new repo):
- **PKCE:** S256 enforced; a wrong verifier returns `invalid_grant`.
- **Codes:** an expired code fails. A reused code fails **and** revokes the grant.
- **Refresh:** rotation works. Replaying an old refresh token returns `invalid_grant` **and**
  revokes the grant.
- **Audience, both ways:**
  - an MCP token on `GET /tasks` and on the WS handshake → rejected;
  - a web JWT and an OAuth `st` state JWT on `/mcp` → 401 with the correct
    `WWW-Authenticate`.
- **Allowlists:**
  - an unlisted client host → error page, with no fetch;
  - a redirect mismatch → error page, **no redirect**;
  - CIMD whose `redirect_uris` lack the URI → rejected;
  - a `resource` mismatch → rejected.
- **Consent CSRF:** a missing or mismatched cookie nonce or CSRF token on the callback or on
  `/oauth/consent` → rejected.
- **Google callback:**
  - an unknown Google id → error page, with no user created in any `REGISTRATION_MODE`;
  - an email match without a linked Google id → rejected;
  - `users.update` is never called.
- **Host gate:** on the MCP host, `/tasks`, `/settings`, `/auth/login` and `/ws` → 404.
- **Metadata:** `resource` is exact; the CIMD flag and `"none"` are present; there is no
  `registration_endpoint`.
- **Revoke:** revoking a grant kills its access token immediately.

**Tools:**
- Each tool makes the same repo calls, `withUserLock` sections and `afterMutation`/event
  emissions as its route; `afterMutation` is never called inside the lock.
- Read tools never purge or delete.
- `move_task_on_board` passes the `boardDnd.test.ts` fixtures.
- Unpin fix: first a failing route test (unpinning an unkeyed, not-begun task block leaves the
  row and its event after a replan); then the row and event go and the replan runs after
  release; keyed, begun (automatic tracking) and started blocks stay plain unpins.
  `unpin_block` covers both modes.
- The `pin_task` (incl. remaining ≤ 0) and `move_block` rejections are covered.
- Time parsing works with and without an offset in a non-UTC zone.

**Live checks:**
1. Run MCP Inspector locally (IP allowlist off) through discovery, OAuth and every tool.
2. Run an off-tailnet curl matrix against the deployed ingress, and record the client IP and
   headers the server sees.
3. Use the real claude.ai connector with Duet to list, create, pin, move, unpin and reorder.
   The open planner should update live. After Revoke, Duet should get a 401 and be prompted to
   reconnect.

## Left to the builder (with recommendations)

- **MCP SDK.** Use `@modelcontextprotocol/sdk` (a version that supports 2025-06-18 or later)
  with a stateless `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`). Mount it
  with `reply.hijack()` + `transport.handleRequest(request.raw, reply.raw, request.body)`. The
  SDK's Express auth router doesn't fit Fastify, so hand-write the AS.
- **How tools reuse route code.** Recommended: extract the route bodies into service functions
  (e.g. `packages/server/src/services/tasks.ts`, taking `(deps, userId, input,
  afterMutation)`). The services own the routes' locked sections and `needs-token` retries,
  moved unchanged. Routes and MCP become thin callers, and the existing route tests stay green
  and unchanged.
  - The alternative, `app.inject` with an internally minted short-lived session JWT, changes no
    routes.
  - But it hands MCP callers web credentials (blurring the token boundary), inherits the reads
    that write, and maps errors through HTTP codes.
- **Awaiting the replan.** Recommended: let `afterMutation` (currently `void`, `app.ts`) return
  the `replanAfterMutation` promise (it never rejects; errors are logged). A write tool awaits
  it, bounded at about 8 s, **only after its locked section has returned** — the replan takes
  the same non-re-entrant lock — then appends the task's placement. A timeout still reports
  success. Replans are serialised and coalesced per user (`serialisePerUser`,
  `replan-queue.ts`).
- **Token details.** Format (opaque recommended), TTLs, table names (e.g. `OAuthGrant`,
  `OAuthAuthCode`, `OAuthAccessToken`, `OAuthRefreshToken`), and pending-authorization storage
  (a signed tx plus cookie recommended, or a DB row).
- **Refresh retry grace.** Without a grace window, a Claude retry after a lost token response
  looks like reuse and revokes the grant. Start with no grace and revisit if it bites.
- **Plugins.** `@fastify/formbody`, `@fastify/cookie` and `@fastify/rate-limit`, or minimal
  equivalents.
- **Ingress routing.** Either `serve.json` path handlers straight to `server:3000` (verify
  whether Tailscale strips the mount path), or one handler to a non-published Caddy `:8081`
  site with an explicit matcher and `respond 404`. Caddy is recommended because it is explicit
  and testable. The builder also settles the `TS_SERVE_CONFIG` shape, the state volume, and
  whether userspace mode works in the LXC.
- **Client IP behind Funnel.** Verify what arrives (`X-Forwarded-For`,
  `Tailscale-Funnel-Request`, the socket address). If it is trustworthy, set a narrow
  `trustProxy` and enable `MCP_IP_ALLOWLIST`. If not, skip it and document why.
- **Remaining details.** Exact env names, instruction text, and list caps.

## Open questions & decisions

1. **Resolved (owner): fix finding 4 for the web too.** In scope; see "Unpin fix".
   `unpin_block` uses the shared path.
2. **Open (builder verification): Claude's exact CIMD `client_id` URL** is unknown beyond its
   claude.ai host. Log the first real request and pin the allowlist to it. Fallback if Claude
   never uses CIMD here: a client ID entered in the connector's Advanced settings is used as a
   public client (confirmed in Anthropic's support docs); the AS then also accepts that static
   `client_id`, with the same redirect allowlist and PKCE.
3. **Resolved (builder's/orchestrator's call): `pin_task` defaults to the remaining time**
   (`durationMs − spentMs`, floor 15 min; remaining ≤ 0 is rejected). See the tools table.
