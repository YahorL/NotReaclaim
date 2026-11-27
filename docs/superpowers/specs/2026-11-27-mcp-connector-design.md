# NotReclaim — MCP connector for Claude Duet

**Date:** 2026-11-27 · **Status:** approved design (owner). Branch `feat/mcp-connector`.

## Intent & why

The owner wants to run NotReclaim from **Claude Duet**, Anthropic's cloud agent. Duet runs in
Anthropic's cloud and reaches tools only through the Claude account's **custom connectors**,
which are remote MCP servers. Through the connector Duet must be able to read tasks, see the
calendar, create, edit and delete tasks, and **move** tasks:

- **in time**: pin a task at a time, move a block, unpin a block back to auto-scheduling;
- **on the Priorities board**: change priority, reorder within a priority, send to backlog.

The owner's requirement is **"I want it to be secure."** The owner signs in with **Google**.
The MCP endpoint will be reachable from the public internet, which the owner accepted. The
rest of the app stays **tailnet-only**.

## Goals / Non-goals / Anti-goals

**Goals**
- Provide a remote MCP server (Streamable HTTP) with OAuth that claude.ai accepts as a custom
  connector and that Duet can use.
- Tools run through the same validation, ownership checks, replan and WS fan-out as the HTTP
  routes. An MCP write looks exactly like a web write: the open planner updates live.
- Each grant can be revoked from Settings and takes effect immediately.

**Non-goals** (straightforward to add later)
- Habit, settings, category and calendar-event writes.
- Start/Stop time tracking.
- Dynamic Client Registration (DCR).
- Signup through MCP.
- Multiple clients beyond claude.ai.

**Anti-goals** (must never happen)
- Anything public beyond the enumerated MCP/OAuth paths.
- Tokens that work in both places: an MCP token accepted as a web/WS session, or a web
  session JWT accepted on `/mcp`.
- A password form on the public host.
- MCP creating, linking or modifying user accounts, including overwriting the stored Google
  refresh token.

## Constraints

**Claude connector requirements** (Anthropic docs: claude.com/docs/connectors/building,
/authentication, support article 11175166)
- **Transport:** remote MCP over Streamable HTTP at a public HTTPS URL on **port 443**. Tool
  results are capped at about 150k characters, and a tool call times out after 240 s. There is
  no sampling and no subscriptions.
- **OAuth basics:** OAuth 2.x with PKCE **S256** (always used).
- **Client identity:** the default identity is "Claude's published identity", which is
  **CIMD**. Claude uses it only if the AS metadata has `client_id_metadata_document_supported:
  true` **and** `"none"` in `token_endpoint_auth_methods_supported`. Otherwise it falls back to
  DCR, which we don't offer, so the connection fails closed.
- **Redirect URI:** exactly `https://claude.ai/api/mcp/auth_callback`.
- **Discovery (RFC 9728 → RFC 8414):**
  - A 401 carries `WWW-Authenticate: Bearer resource_metadata="…"`.
  - `resource` must equal the MCP URL exactly, including the path.
  - Only the first `authorization_servers` entry is used.
- **Supported auth spec versions:** 2025-03-26, 2025-06-18 and 2025-11-25.
- **Token endpoint:**
  - Requests are `application/x-www-form-urlencoded`.
  - Timeout is 10 s, or 30 s for a refresh.
  - A failed refresh must return `invalid_grant`.
  - Refresh tokens rotate (public client).
- **Anthropic egress:** `160.79.104.0/21` (connector docs) and `153.61.208.0/20` (API IP page).

**Deploy topology today**
- `docker-compose.yml` runs `db`, `server` (`expose: 3000`) and `caddy`. Caddy is bound to
  `127.0.0.1:8080`, and `tailscale serve --bg 8080` on the host publishes it tailnet-only
  (`docs/deploy/tailscale.md`).
- `docker/Caddyfile` sends an explicit `@api` path list to `server:3000`. `/tasks`, `/habits`
  and `/settings` are sent there only for non-`text/html` requests. Everything else gets the SPA.
- The host is a Proxmox LXC/VM (`docs/deploy/proxmox-setup.md`). Main auto-deploys
  (`docs/deploy/auto-deploy.md`). `.env` holds the secrets.

## Approaches considered

| Axis | Option | Trade-off | Decision |
|---|---|---|---|
| Where MCP runs | **A: inside the Fastify server** (new modules) | Reuses routes' validation, `assertOwnCategory`, owner-scoped repos, `afterMutation` → serialised replan (`replan-router.ts`) → `schedule.updated`/`task.changed` WS. One process, one DB pool. | **Picked** |
| | B: separate MCP service calling the HTTP API | Clean isolation, but it must hold a **30-day web session JWT** (`auth/token.ts`). That is a long-lived full-power credential in a second internet-facing process, and two auth systems to keep in sync. | Rejected |
| Public ingress | **1: second Tailscale node** (compose sidecar, own hostname, **Funnel :443**), path-allowlisted | Separates the public surface from the tailnet app by hostname and network. Needs a tagged auth key and Funnel ACL. | **Picked** |
| | Funnel on the existing node | Funnel is per node and port. Funnelling :443 publishes the whole app. | Rejected |
| | Cloudflare Tunnel | Needs an owned domain, which the owner doesn't have. | Rejected |
| Public sign-in | **Google only** | No password-guessing surface. The owner already logs in with Google. | **Picked** |
| | Password form | Brute-force target on a public host. | Rejected (anti-goal) |

## Risks / findings (read first)

These come from reading the code. None blocks the decisions above, but each changes how the
work must be done.

1. **Token confusion is live today.** `sessionUserId` (`packages/server/src/auth/token.ts`)
   accepts **any** JWT signed with `JWT_SECRET` that has a `sub`. It checks no `aud` and no
   type. An MCP access token issued as a JWT with the same secret would therefore be a valid
   web and WS session. **Design response:** MCP tokens are **opaque and checked against the
   DB** (see Token model). Also harden `sessionUserId` to reject payloads that carry `aud`,
   `typ` or `mt`, so a future JWT can't slip through. Test both directions.
2. **The existing Google flow can't be reused for MCP sign-in.**
   - `createGoogleClient().getConsentUrl` (`packages/google/src/google-client.ts`) hard-codes
     `access_type: 'offline'`, `prompt: 'consent'` and the **calendar** scope.
   - `exchangeCode` throws if Google returns no refresh token.
   - `exchangeCodeForLink` (`token-service.ts`) returns a refresh token for storage.

   **Design response:** add identity-only methods to `packages/google`: scopes
   `openid email`, no offline access, `prompt=select_account`, and verification of the
   `id_token` with `audience = clientId`. Then widen the `AppDeps.google` `Pick`
   (`app.ts`). The redirect URI is already a per-call argument, so a second callback host
   works.
3. **The MCP callback must not copy `/auth/google/callback`.** The existing handler
   (`auth-routes.ts`):
   - links by verified **email** (branch 2);
   - calls `link()`, which **overwrites `googleRefreshToken`** and clears the broken flag;
   - can **create users** (branch 3).

   The MCP callback uses **`users.findByGoogleId` only**: no email branch, no `link()`, no
   create. It ignores `REGISTRATION_MODE`.
4. **"Unpin back to auto" orphans manually pinned blocks.**
   - `POST /schedule` (`schedule-routes.ts`) creates `{pinned:true}` with **no `engineKey`**.
   - `applyDesiredSchedule` (`packages/core/src/apply.ts`) only tracks rows that are pinned
     or keyed. A key can also be released from a pinned holder (`apply.ts`, "Release the key
     from the pinned holder").
   - So `PATCH {pinned:false}` on an unkeyed row leaves a row that is never swept, diffed or
     counted as busy (`assemble.ts` treats only pinned rows as fixed). Meanwhile the engine
     places the task's remaining time again, so the planner shows the task twice.

   The web Unpin button (`WeekGrid.tsx` `onUnpin`, `Planner.tsx`) has **the same bug today**.
   **Design response:** see `unpin_block`. A shared server-side fix that also covers the web
   is an open question.
5. **Some "reads" write.**
   - `GET /tasks` purges completed tasks older than 30 days.
   - `GET /schedule` in manual mode (`requireStartToTrack`) **deletes** ended, never-started
     blocks and their Google events.

   MCP read tools must **not** call these paths. They read repos directly, so `readOnlyHint`
   holds (see Design → reuse).
6. **Plumbing gaps.**
   - Fastify v4 has no `application/x-www-form-urlencoded` parser, and none is in
     `packages/server/package.json`. The token endpoint and the consent POST need one.
   - There is no cookie plugin.
   - `Fastify(...)` sets no `trustProxy`, so `request.ip` is the proxy hop. **Per-IP rate
     limiting and the Anthropic IP allowlist are meaningless until client-IP forwarding
     through Funnel is verified.**
7. **Block routes are loose.**
   - `PATCH /schedule/:id` accepts habit and event blocks. It checks `startsAt < endsAt` only
     when both are sent.
   - `POST /schedule` doesn't check the task's status or whether the time is in the past.
     The memory ledger has an open bug, "past-slot block creation silently vanishes".

   MCP tools validate more strictly than the routes do (see the tools table).

## Design

### Components

```
claude.ai / Duet (Anthropic cloud)
   │ HTTPS :443  (Funnel, public)
   ▼
[mcp-ingress]  tailscale/tailscale sidecar, hostname notreclaim-mcp, tag:mcp, userspace
   │ http (compose network) — path allowlist, 404 otherwise
   ▼
[server:3000]  Fastify  ── public-host gate ── /mcp, /.well-known/*, /oauth/*
                         └─ existing routes (reachable only via tailnet Caddy)
Owner's browser ──(public)──▶ /oauth/authorize → Google → /oauth/google/callback → consent
Owner's browser ──(tailnet)─▶ Settings → "Connected apps" (list / revoke)
```

### Ingress

- **Sidecar.** Add a compose service `mcp-ingress` (image `tailscale/tailscale`, pinned) with:
  - `TS_AUTHKEY` (tagged `tag:mcp`) and `TS_HOSTNAME=notreclaim-mcp`;
  - a state volume and `TS_SERVE_CONFIG` with `AllowFunnel` on `:443`;
  - userspace networking, so no `/dev/net/tun` is needed in the LXC (**builder must
    verify**).
- **Tailnet policy.**
  - Grant `tag:mcp` the `funnel` node attribute.
  - Give `tag:mcp` **no outbound grants**, so the public node can't reach other tailnet
    devices.
- **Exact public paths.** All of these, and nothing else:
  - `/mcp`
  - `/.well-known/oauth-protected-resource`
  - `/.well-known/oauth-protected-resource/mcp`
  - `/.well-known/oauth-authorization-server`
  - `/oauth/authorize`, `/oauth/google/callback`, `/oauth/consent`, `/oauth/token`, and
    `/oauth/revoke` if built
- **Defense in depth: two layers.**
  - **Ingress allowlist.** Either `serve.json` path handlers or a dedicated Caddy site, for
    example `:8081`, not host-published. See "Left to the builder".
  - **Server-side public-host gate.** An `onRequest` hook: when the request's host is the
    MCP host, any path outside the set above gets a **404**. Tested.
- **Fail closed.** The MCP/OAuth routes are registered **only when `MCP_PUBLIC_URL` is set**.
  The main tailnet node and its Caddy are unchanged apart from the Connected-apps paths below.

### OAuth authorization server (in-process)

**Metadata**

Protected-resource metadata is served at `/.well-known/oauth-protected-resource/mcp` and the
bare path:

```json
{ "resource": "https://notreclaim-mcp.<tailnet>.ts.net/mcp",
  "authorization_servers": ["https://notreclaim-mcp.<tailnet>.ts.net"],
  "bearer_methods_supported": ["header"], "scopes_supported": ["notreclaim"] }
```

AS metadata contains:
- `issuer`, `authorization_endpoint`, `token_endpoint`, optionally `revocation_endpoint`;
- `response_types_supported:["code"]`;
- `grant_types_supported:["authorization_code","refresh_token"]`;
- `code_challenge_methods_supported:["S256"]`;
- `token_endpoint_auth_methods_supported:["none"]`;
- `client_id_metadata_document_supported:true`;
- **no `registration_endpoint`**.

Every URL is built from `MCP_PUBLIC_URL`, never from the request `Host`.

**Authorization flow**

```
1  Claude → browser → GET /oauth/authorize?response_type=code&client_id=<https URL>
       &redirect_uri&code_challenge&code_challenge_method=S256&state&resource&scope
2  Server validates:
     client_id is an https URL on MCP_ALLOWED_CLIENT_HOSTS (default claude.ai)
     redirect_uri ∈ MCP_ALLOWED_REDIRECT_URIS (exact; default https://claude.ai/api/mcp/auth_callback)
     method == S256; resource == MCP URL (absent → default to it); response_type == code
   Fetches the CIMD: allowlisted host only, no redirects, ~5 s timeout, small size cap, cached.
   Requires doc.client_id == client_id and redirect_uri ∈ doc.redirect_uris.
   Takes client_name for display.
   On any failure: render an error page. Never redirect to an unvalidated redirect_uri.
3  Server stores the pending authorization: a signed tx token with its own claim (e.g. `mt`,
   never `sub`), 10 min, bound to a random nonce in a `__Host-` cookie (SameSite=Lax,
   Secure, HttpOnly). Then 302 to Google with the identity-only scope,
   redirect_uri = MCP_PUBLIC_URL/oauth/google/callback, state = tx.
4  GET /oauth/google/callback: verify the tx and the cookie nonce, exchange the code, verify
   the id_token. users.findByGoogleId(sub). No match → error page:
   "This Google account isn't linked to a NotReclaim account — link it in the app first."
5  Render the consent page (server-side HTML, no SPA). It shows:
     client name and client_id host; the NotReclaim account email;
     the scope in plain words: read tasks/calendar, create/edit/delete/move tasks;
     Approve and Deny buttons.
   The form carries the tx and a CSRF token bound to the cookie.
6  POST /oauth/consent:
     Deny → 302 redirect_uri?error=access_denied&state
     Approve → create the grant row and a single-use auth code (TTL ≤ 60 s, stores
       code_challenge, redirect_uri, resource, grantId)
       → 302 redirect_uri?code&state&iss
7  POST /oauth/token (form-urlencoded), grant_type=authorization_code. Mark the code used
   atomically; verify PKCE, redirect_uri, client_id and resource → access + refresh token.
   A code presented twice → revoke the grant it minted.
8  grant_type=refresh_token: atomic rotate. A refresh token presented twice → revoke the
   whole grant. All failures → 400 invalid_grant.
```

Consent and error pages send:
- `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://claude.ai; frame-ancestors 'none'`
- `Cache-Control: no-store`
- `Referrer-Policy: no-referrer`

`form-action` must include the redirect origin, because Chrome applies it to the
post-submit redirect.

### Token model

| Artifact | Format | TTL (rec.) | Storage |
|---|---|---|---|
| Auth code | 256-bit random | ≤ 60 s, single use | SHA-256 hash; PKCE challenge, redirect_uri, resource, grantId, usedAt |
| Access token | opaque, 256-bit, prefix e.g. `nra_` | 1 h | SHA-256 hash, grantId, resource, expiresAt |
| Refresh token | opaque, 256-bit, prefix `nrr_` | 30 d idle, rotated on every use | SHA-256 hash, grantId, expiresAt, usedAt/replacedById |
| Grant | row | until revoked | userId, clientId, clientName, scope, createdAt, lastUsedAt, revokedAt (cascade from User) |

**Validation on `/mcp`.** Each request does all of the following:
- hashes the bearer token and looks it up;
- checks expiry, `grant.revokedAt == null`, `resource == MCP URL` and that the user exists;
- sets `request.userId`;
- updates `lastUsedAt`, throttled.

A failure returns `401` with `WWW-Authenticate: Bearer resource_metadata="<MCP_PUBLIC_URL>/.well-known/oauth-protected-resource/mcp", error="invalid_token"`.

**Audience separation is structural.**
- `/mcp` never calls `jwtVerify`, and a web JWT is not in the token table.
- `app.authenticate` (`app.ts`) only accepts JWTs, so an opaque token fails it. This also
  covers WS `verifySession`.

Opaque tokens also make Revoke take effect at once. A JWT access token would stay valid
until it expires.

### MCP endpoint

- `POST`/`GET`/`DELETE /mcp`, guarded by the bearer check above.
- Tools are registered in a new `packages/server/src/mcp/` module tree, wired from `buildApp`
  behind the `MCP_PUBLIC_URL` flag.
- The server instructions and every tool description must say:
  - NotReclaim **auto-schedules**: you add or modify tasks, and NotReclaim decides when they
    happen;
  - after a write the schedule is re-planned within a few seconds, so call `get_calendar` to
    see placements;
  - times are in the user's `settings.timezone`.
- **Time conventions.**
  - **Input** is ISO 8601. Without an offset, it is read as wall time in
    `settings.timezone` (luxon). A date-only `dueBy` means 23:59 local that day, matching the
    web default in `packages/web/src/app/tasks/taskForm.ts`.
  - **Output** is ISO with the zone's offset plus a short label such as "Fri 28 Nov 14:00".
    Durations are in minutes. Priority is a label (`critical|high|medium|low`, mapping
    `priority ≤1/2/3/≥4` as in `packages/web/src/app/priorities/priorityBucket.ts`).
- Lists are capped (for example 200 items) to stay well under the 150k-character limit.

**Reuse.** Tools call the **same code the routes run**. The recommendation is to extract the
route bodies into service functions and call them from both the routes and MCP (see "Left to
the builder").

### Tools

Annotations: **R** = `readOnlyHint`, **D** = `destructiveHint`, **I** = `idempotentHint`.

| Tool | Inputs | Output | Maps to |
|---|---|---|---|
| `list_tasks` (R) | `status?: active\|backlog\|completed\|all` (default active = pending+scheduled), `limit?` | id, title, priority label, status, duration/spent/left min, dueBy, notBefore, category name, subtasks, board position, next stored block | `tasks.listByUser` + `computeSpentMs` (as `attachSpent` in `task-routes.ts`). **No 30-day purge.** |
| `get_task` (R) | `taskId` | the above plus all upcoming blocks for the task | `tasks.findById` + `scheduledBlocks.listByUserInRange` |
| `get_calendar` (R) | `from?`, `to?` (default local today 00:00 → +7 d; max about 31 d) | merged, time-sorted items: task blocks (`pinned`, `started`), habit blocks, Google events, app events, blocked time (`kind`); plus `unscheduled` warnings | `scheduledBlocks.listByUserInRange` + `calendarEvents.listByUserInRange` (range via `range.ts` semantics); warnings from `computeDesiredSchedule(...).unscheduled` (as `/schedule/preview`), excluding undated tasks. **No manual-mode discard sweep**: blocks the sweep would discard are filtered out, not deleted. |
| `create_task` | `title`, `durationMinutes`, `priority?` (default low = 4, as the web), `dueBy?` (omitted = no deadline), `notBefore?`, `category?` (name or id), `split?` (default true → `settings.defaultMin/MaxChunkMs`; false → min = max = duration, per `taskForm.ts`), `minChunkMinutes?`/`maxChunkMinutes?` | created task | `POST /tasks` path (`createTaskSchema`, `assertOwnCategory`, `afterMutation 'created'`) |
| `update_task` (I) | `taskId`, any of title, durationMinutes, priority, dueBy (null clears), notBefore (null clears), category (null clears), chunk minutes, `status?: pending\|backlog\|completed` | updated task | `PATCH /tasks/:id` path (merged chunk-order check, `completedAt` handling) |
| `complete_task` (I) | `taskId` | updated task | `PATCH /tasks/:id {status:'completed'}` |
| `delete_task` (D) | `taskId` | `{deleted:true}` | `DELETE /tasks/:id` path (cascades blocks and subtasks) |
| `add_subtask` | `taskId`, `title` | subtask | `POST /subtasks` path (no replan, `task.changed`) |
| `update_subtask` (I) | `subtaskId`, `title?`, `done?` | subtask | `PATCH /subtasks/:id` |
| `delete_subtask` (D) | `subtaskId` | `{deleted:true}` | `DELETE /subtasks/:id` |
| `move_task_on_board` (I) | `taskId`, `column: critical\|high\|medium\|low\|backlog`, `position` (1-based, clamped) **or** `before`/`after` a taskId | updated task + new column order | Server-side port of `taskMovePatch` + `insertionSortOrder` + `sortBucket` (`packages/web/src/app/priorities/boardDnd.ts`, `priorityBucket.ts`). The server can't import web code, so put the pure functions in `packages/core` (or server) with tests mirroring the web ones. Ideally the web imports them back later. Membership: active tasks by priority bucket; backlog = `status:'backlog'`. Then `PATCH /tasks/:id`. A no-op move doesn't write, since every PATCH replans. |
| `pin_task` | `taskId`, `start`, `durationMinutes?` (default task `durationMs`, minimum 15, as `pinnedBlockTimes` in `scheduleDrop.ts`) | block (local times) | `POST /schedule` path → `{pinned:true}` block, `afterMutation`. **Stricter than the route:** reject `start < now`, and reject `completed`/`archived` tasks. |
| `move_block` (I) | `blockId`, `start`, `end?` (default: keep length) | block | `PATCH /schedule/:id {startsAt, endsAt, pinned:true}`, exactly what a drag commits (`InteractiveBlock.tsx`). **Task blocks only**: habit and event blocks are rejected. Always sends both ends, validates start < end, and rejects `end ≤ now`. |
| `unpin_block` (I) | `blockId` | `{unpinned:true, mode}` | Task blocks only; started blocks rejected (time tracking is out of scope). **Keyed block** (`engineKey != null`): `PATCH {pinned:false}`, after which the engine re-diffs it. **Unkeyed block** (finding 4): delete the row, using the `DELETE /schedule/:id` path including the Google mirror delete, **then trigger a replan**. That route deliberately doesn't replan, so call `afterMutation` here. The engine then places the freed time. |

**Write results.** Each write returns the mutated entity at once. Whether to also wait,
bounded, for the replan and report placements is left to the builder.

### Settings → "Connected apps" (tailnet-only)

- **API.** `GET /auth/connected-apps` lists the caller's non-revoked grants: client name,
  client_id host, created, last used. `DELETE /auth/connected-apps/:id` sets `revokedAt` and
  deletes its tokens. Both use the web session guard.
- **Paths.** Keep these under `/auth/`, not `/oauth/`, so they can never fall into the public
  set. Add `/auth/connected-apps*` to the Caddy `@api` matcher (`docker/Caddyfile`) and to
  the Vite proxy (`packages/web/vite.config.ts` lists `/auth/*` routes one by one).
- **UI.** A `ConnectedAppsSection` in `packages/web/src/app/settings/`, rendered in
  `pages/Settings.tsx` next to `AccountSection`. It lists the grants, each with a Revoke
  button (with confirm) and an empty state.

### Config / env

| Var | Purpose |
|---|---|
| `MCP_PUBLIC_URL` | e.g. `https://notreclaim-mcp.<tailnet>.ts.net`. Unset → no MCP/OAuth routes. MCP resource = `${MCP_PUBLIC_URL}/mcp`; Google callback = `${MCP_PUBLIC_URL}/oauth/google/callback`. |
| `MCP_ALLOWED_CLIENT_HOSTS` | CIMD host allowlist (default `claude.ai`). |
| `MCP_ALLOWED_REDIRECT_URIS` | Exact redirect allowlist (default `https://claude.ai/api/mcp/auth_callback`). |
| `MCP_IP_ALLOWLIST` | Optional CIDRs for `/mcp` + `/oauth/token` (+ `/oauth/revoke`). Default: the two Anthropic ranges, active **only** if client-IP forwarding is verified. |
| `TS_AUTHKEY_MCP` | Sidecar auth key (tagged, in `.env`). |

Validate these in `loadServerConfig` (`packages/server/src/config.ts`).

### Owner one-time setup

1. **Tailscale admin.**
   - Create a tagged (`tag:mcp`), reusable or ephemeral-off auth key.
   - Add the `funnel` nodeAttr for `tag:mcp` and give it no outbound ACL.
   - HTTPS certs are already on.
2. **`.env`.** Set `TS_AUTHKEY_MCP` and `MCP_PUBLIC_URL`, then `docker compose up -d`.
3. **Google Cloud Console** (same OAuth client as `docs/deploy/google-oauth.md`). Add the
   authorized redirect URI `https://notreclaim-mcp.<tailnet>.ts.net/oauth/google/callback`.
4. **Check publicity.** Off-tailnet (e.g. phone on cellular), run
   `curl https://notreclaim-mcp…/.well-known/oauth-authorization-server`. It should return
   JSON. `…/tasks` and `/` should return 404.
5. **claude.ai.** Go to Settings → Connectors → Add custom connector. URL:
   `https://notreclaim-mcp.<tailnet>.ts.net/mcp`, leave Advanced empty, and use Claude's
   published identity. Then Connect → Google → consent → Approve. Enable it for Duet.
6. **Check the grant.** Confirm it appears under Settings → Connected apps on the tailnet app.

Write this up as `docs/deploy/mcp-connector.md`.

## Security threat model

| Threat | Mitigation |
|---|---|
| Internet reaches the full app via the MCP host | Exact path allowlist at ingress **and** server host gate; separate node; `tag:mcp` has no tailnet egress |
| Stranger obtains a token | Only an existing NotReclaim user with a **linked Google id** can complete sign-in; no password form; no signup |
| Rogue client / open redirect / SSRF via `client_id` | CIMD only from allowlisted hosts, no redirects, size/time caps; exact `redirect_uri` allowlist; no DCR |
| Auth-code interception / replay | PKCE S256 required, code ≤ 60 s, single use (atomic), reuse revokes the grant |
| Refresh-token theft | Rotation on every use, hashed at rest, reuse revokes the whole grant; Revoke in Settings |
| MCP token used as web session, or the reverse | Opaque DB tokens vs JWT sessions; `sessionUserId` hardened; both directions tested |
| Connect-CSRF (attacker sends the owner an authorize link from *their* Claude) | Explicit consent page naming client and account, never auto-approve, `select_account`; `__Host-` cookie binds tx to the browser that started it |
| Clickjacking the consent page | `frame-ancestors 'none'` |
| Brute force / DoS on `/oauth/*` | Rate limiting (per IP once verified, plus a global ceiling); 256-bit secrets |
| Google sign-in tampering | tx token with distinct claim, 10 min, cookie nonce; `id_token` verified against `GOOGLE_CLIENT_ID` |
| Google calendar grant clobbered | MCP callback never calls `link()` and requests no offline access |
| Data exfiltration by a prompt-injected agent | Scope limited to tasks/schedule; no settings, habits or account tools; Revoke |
| Secrets in logs | Never log tokens or codes; don't log the query string of `/oauth/*` callbacks |

## Testing & verification

**OAuth unit/integration tests** (server, via `app.inject`, mocked repos and Google; the new
DB repo also gets `@notreclaim/db` integration tests):

- **PKCE:** S256 enforced (`plain` rejected); wrong verifier → `invalid_grant`.
- **Codes:** a code expires; a second use fails **and** revokes the grant's tokens.
- **Refresh:** rotation issues a new pair and invalidates the old one. Replaying the old one →
  `invalid_grant` **and** the whole grant is revoked.
- **Audience, both directions:**
  - an MCP access token on `GET /tasks` → 401;
  - an MCP access token on the WS handshake → rejected;
  - a web session JWT (and an OAuth `st` state JWT) on `/mcp` → 401 with the correct
    `WWW-Authenticate`.
- **Allowlists:**
  - non-allowlisted `client_id` host → error page, no fetch;
  - mismatched `redirect_uri` → error page, **no redirect**;
  - CIMD whose `redirect_uris` lacks the requested URI → rejected;
  - `resource` mismatch → rejected.
- **Google callback:**
  - unknown Google id → error page, no user created in any `REGISTRATION_MODE`;
  - a known email with no linked Google id → rejected;
  - `users.update` is never called.
- **Public-host gate:** with the MCP host header, `/tasks`, `/settings`, `/auth/login` and
  `/ws` → 404, while the allowlisted paths work.
- **Metadata:** `resource` equals `MCP_PUBLIC_URL/mcp` exactly; AS metadata has the CIMD
  flag, `"none"` and no `registration_endpoint`.
- **Revoke** via the Connected-apps route invalidates the access token immediately.

**Tool tests:**
- each tool against mocked repos, asserting the same repo calls and `afterMutation`/event
  emissions as its route;
- read tools never purge or delete;
- `move_task_on_board` uses the same fixtures as `boardDnd.test.ts`;
- `unpin_block` covers both the keyed and the unkeyed branch;
- `pin_task`/`move_block` rejections: past time, habit block, completed task;
- time parsing with and without an offset in a non-UTC zone.

**Live checks:**
1. **MCP Inspector** against a local server (IP allowlist off): discovery, the full OAuth
   dance, every tool.
2. **The deployed ingress** from off-tailnet: the path-allowlist curl matrix, and record what
   client IP and headers the server sees.
3. **The real claude.ai connector:** connect, ask Duet to list, create, pin, move, unpin and
   reorder tasks, and watch the open planner update live. Revoke in Settings and confirm Duet
   gets 401 and is prompted to reconnect.

## Left to the builder

- **MCP SDK.** Recommended: `@modelcontextprotocol/sdk` (pin a version that supports
  2025-06-18 or later) with a **stateless** `StreamableHTTPServerTransport`
  (`sessionIdGenerator: undefined`). Mount it in Fastify via `reply.hijack()` +
  `transport.handleRequest(request.raw, reply.raw, request.body)`. The SDK's Express auth
  router doesn't fit Fastify, so hand-write the AS.
- **Reuse mechanism.** Recommended: **extract route bodies into service functions**, e.g.
  `packages/server/src/services/tasks.ts` taking `(deps, userId, input, afterMutation)`, with
  thin routes and MCP on top. This is faithful, and it needs no internally minted web session.
  - The alternative, `app.inject` with a short-lived internal session JWT, changes no routes.
    But it mints web-session credentials for MCP callers (blurring the token boundary),
    inherits the "reads that write" side effects, and maps errors through HTTP codes.
  - Either way, the existing route tests must stay green and unchanged.
- **Awaiting the replan.** Recommended: return immediately, but let `afterMutation` expose its
  replan promise. Today it is `void` in `app.ts`. Write tools then await it with a bound
  (e.g. ≤ 8 s, well under 240 s) and append the task's new placement. Replans are serialised
  and coalesced per user (`replan-queue.ts`), so concurrent tool calls are safe. A timeout
  still returns success.
- **Token details.** Format (opaque recommended), exact TTLs, table and model names
  (`OAuthGrant`/`OAuthAuthCode`/`OAuthAccessToken`/`OAuthRefreshToken` or a single token
  table), and whether to add a short refresh-retry grace window. Without one, a Claude retry
  after a lost token response looks like reuse and revokes the grant; recommendation: no
  grace at first, revisit if it bites.
- **Pending-authorization storage.** A signed tx token plus cookie (recommended), or a DB row.
- **Libraries.** `@fastify/formbody` + `@fastify/cookie` + `@fastify/rate-limit`, or small
  in-plugin equivalents.
- **Ingress routing.** Either `serve.json` path handlers straight to `server:3000` (verify
  whether Tailscale strips the mount path), or one handler to a non-published Caddy `:8081`
  site with an explicit matcher and `respond 404`. Recommended: Caddy, because its matcher is
  explicit and testable. Also: the `TS_SERVE_CONFIG` shape, the state volume, userspace mode
  inside the LXC.
- **Client IP behind Funnel.** Verify what reaches the server (`X-Forwarded-For`,
  `Tailscale-Funnel-Request`, the socket address). If a trustworthy client IP exists, set
  Fastify `trustProxy` narrowly and enable `MCP_IP_ALLOWLIST` on `/mcp` + `/oauth/token`. If
  not, skip it and document why. **Never** IP-restrict `/oauth/authorize`,
  `/oauth/google/callback` or `/oauth/consent`: they come from the owner's browser.
- Exact env names, server instructions text, list caps.

## Open questions

1. **Fix finding 4 for the web too?** The cleanest fix lives in `PATCH /schedule/:id`: when
   `pinned:false` is applied to an unkeyed task block, delete it and replan. That changes web
   Unpin behaviour, which is a separate owner-approved change. Until then, `unpin_block`
   handles both cases itself.
2. **Claude's exact CIMD `client_id` URL.** We know only that it is on claude.ai. The builder
   logs the first real `/oauth/authorize` and pins the allowlist. If Claude never uses CIMD
   against this AS, the fallback is a static pre-registered public client entered in the
   connector's Advanced settings (`MCP_STATIC_CLIENT_ID`). Only adopt it if needed.
3. **Should `pin_task` default to the task's *remaining* time** (`durationMs − spentMs`)
   instead of `durationMs`? The web drag uses `durationMs`. This spec mirrors the web unless
   the owner prefers otherwise.
