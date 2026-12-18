# NotReclaim — MCP connector: amendments, build decisions, follow-ups

**Companion to** [`2026-11-27-mcp-connector-design.md`](2026-11-27-mcp-connector-design.md) (the
approved spec). **Branch** `feat/mcp-connector`, complete at `125dcf8` (2026-11-27). **Plan**
`docs/superpowers/plans/2026-11-27-mcp-connector.md`.

This doc makes the build-time record durable. Its sources were the SDD ledger and the pre-flight
scan, both in a git-ignored workspace. Every entry states its decision inline, so you don't
need those files. **Section 1 was checked against the code at `125dcf8`.** Sections 2 and 3 are
transcribed from the ledger and the pre-flight scan; only items tagged *(verified)* were
re-checked in code.

**Ids**
- `P<n>` is a pre-flight task-pair row; `T<n>` (pre-flight) is a per-task row.
- `T<n>-c<k>` is a pre-review ruling on an implementer's concern.
- `T<n>-I<k>` / `T<n>-M<k>` is a fix-round ruling on an Important or Minor review finding.
- `FW-<n>` is the final fix wave; `E<n>` is an early call made before the ledger existed.

---

## 1. Amendments to the approved spec

Each row records where the shipped behavior departs from the spec's text. The spec text stays
as approved. Rows marked **not a departure** were asked about and are kept for the record.

| # | Ruling | Spec text | Shipped behavior | Why |
|---|---|---|---|---|
| A1 | T7-I3 | "Rate limiting on all `/oauth/*` routes: per IP … plus a global ceiling" | The global ceiling (120/min) covers only the browser legs: authorize, Google callback and consent. `/oauth/token` gets only the per-IP limit, and only when `MCP_CLIENT_IP_HEADER` is set. | A shared ceiling would let an anonymous sender break Duet's refresh. 256-bit secrets need no throttle. |
| A2 | T10-M1 | "Bearer-auth failures on `/mcp` are also counted"; a failure → 401 | A bearer failure on `/mcp` **always** answers 401 with the challenge, never 429. Failures are counted and logged only. *(This overrides the plan and pre-flight P22's per-IP 429, not the spec's wording.)* | Behind the allowlist, only Claude's shared egress reaches the IP key, so a 429 could only block Claude's own refresh-on-401. |
| A3 | T11-c1 | "Time input. ISO 8601" | Only `YYYY-MM-DD` or a date-time with at least `HH:MM` is accepted (optional seconds, fraction, `Z`/±HH:MM). `YYYY`, `YYYY-MM`, a bare time, and week or ordinal dates are rejected with a clear error. | The one parse helper owns input semantics, so tool schemas don't each re-implement it. |
| A4 | T14-I1 | "A no-op move doesn't write" | A patch whose fields all equal the stored row (a tie move included) writes nothing, doesn't replan, and returns `moved:false`. *(This applies the spec's text over the plan's narrower null-only definition. It is not a departure from the spec.)* | Every PATCH replans, and a tie move otherwise never settles. |
| A5 | T15-I1 | `move_block`: "rejects end ≤ start and end ≤ now" | It also refuses a Started block, a begun block (`startsAt ≤ now`, checked on the locked row) and a new start before now. | Begun or Started time is tracked; moving it would erase, relocate or fabricate spent time. |
| A6 | FW-4 | `move_block`: no length limit | A moved block is at most `MAX_DURATION_MINUTES` (10 080 min, one week), the same as `pin_task`'s `durationMinutes` cap. | Parity with `pin_task`. |
| A7 | T15-M2 | `pin_task`: "Rejects … completed/archived tasks" | It also rejects **backlog**: any `LEAVES_PLAN` status. The message points to `move_task_on_board` or `update_task` to reactivate. | The web can't pin a backlog task, and a running piece on a parked task would never end. |
| A8 | — (spec OQ3) | `pin_task` default: remaining time, floor 15 min | As specified: `durationMs − spentMs`, floor 15 min, and remaining ≤ 0 is rejected. **Not a spec departure.** It departs on purpose from the web drag, which pins the full `durationMs`. | An agent pinning "the task" means the rest of it. Gap: see follow-up D3. |
| A9 | T17-I1 | Ingress path allowlist (shape left to the builder) | The Caddy `:8081` `@public` site is an exact, case-sensitive `expression` on `{http.request.uri.path}`, not the `path` matcher. | `path` is case-insensitive and matches the cleaned path (`/MCP`, `//mcp`, `/tasks/../mcp`), while the raw URI gets forwarded. |
| A10 | T17-I1b | "Fail closed: MCP/OAuth routes registered only when `MCP_PUBLIC_URL` is set" | Also: with MCP **off**, any request stamped `X-NotReclaim-Surface: public` gets a quiet 404 before auth (`app.ts`). | Covers a sidecar running while `MCP_PUBLIC_URL` is blank or mistyped. |
| A11 | — | Tools table | **14 tools** (the subtask row counts as three). This matches the spec table, so it is **not a departure.** It is recorded because no prose in the spec states a count. `docs/deploy/mcp-connector.md` says 14. | — |
| A12 | P-T8 owner note / OQ2 | "Log the first real request and pin the allowlist to it" (the exact CIMD `client_id`) | CIMD is pinned by **host** (`MCP_ALLOWED_CLIENT_HOSTS`, compared as `host[:port]`) plus the exact redirect allowlist. There is no exact-`client_id` pin. | The real `client_id` is still unknown, and the redirect allowlist confines codes to claude.ai. Follow-up S5. |
| A13 | T17-M2 | Sidecar on the compose network | There is a dedicated `mcp-edge` network with only the sidecar and Caddy on it. The server isn't reachable from the sidecar directly. | Narrower blast radius for the public node. Residual: S6. |
| A14 | E4 | Endpoint `POST`/`GET`/`DELETE /mcp`; `/oauth/revoke` "if built" | `/oauth/revoke` is not built: no `revocation_endpoint`, not in `PUBLIC_PATHS` or Caddy. `GET` and `DELETE /mcp` answer 405 `Allow: POST` **after** the bearer check. | The stateless SDK transport has no SSE stream and no session. Revoke lives in Settings. |
| A15 | T9-c1 | Token endpoint: "Every failure → 400 invalid_grant" | A DB or repo failure answers 500 `server_error` (no-store). Every client-side refusal is still `invalid_grant`. | Keeps a transient outage retryable instead of forcing re-auth. Caveat: a `createGrant` 500 still burns the code (D5). |
| A16 | T9-c2 | "A code presented twice → revoke its grant" | Requests are validated before the credential is consumed: a missing field (either grant) or a mismatched `resource` on **refresh** is refused without consuming or revoking. On the **code** grant a wrong `resource` is checked *after* redeem, so it burns the code, and a replay carrying it still revokes. | Validating before consuming stops a malformed first use from burning a legit credential. |
| A17 | T8 ruling | Deny → `302 redirect_uri?error=access_denied&state` | The Deny redirect also carries `iss`. | RFC 9207 puts `iss` on error responses too. |
| A18 | T7-c2 | Host gate: "when the request's host is the MCP host" | A request is public if it carries the ingress stamp, **or** `Host` names the public host, **or** any `X-Forwarded-Host` does. Names are compared canonically (case, trailing dot, default port). | Fails closed; a spoofed public host only 404s the spoofer. |
| A19 | E7 / P23 | Topology `sidecar → server:3000`; client IP via "a narrow `trustProxy`" | The path is sidecar → `caddy:8081` → `server:3000`. There is **no `trustProxy`**: Caddy stamps `X-NotReclaim-Client-IP {client_ip}` (strict right-to-left XFF), and `MCP_CLIENT_IP_HEADER` names the header to read. | The spec allowed Caddy. A stamped single-value header can't be spoofed by a client-prepended XFF. |
| A20 | E5 / T10 note | `MCP_IP_ALLOWLIST` "active only if client-IP forwarding is verified" | It is active only when `MCP_CLIENT_IP_HEADER` is set. With it set, a request **missing** that header gets 403 on `/mcp` and `/oauth/token`. | An unclassifiable request fails closed. |
| A21 | E6, E8 | Config table (5 vars); setup step 2 "`docker compose up -d`" | Added `MCP_STATIC_CLIENT_ID` (OQ2 fallback) and `MCP_CLIENT_IP_HEADER`. The sidecar runs only with `COMPOSE_PROFILES=mcp` in `.env`. Every blank `MCP_*` var counts as unset (P12). `MCP_PUBLIC_URL` must be an https origin with no path (http only for localhost). | Compose always passes `${VAR:-}`. Without the profile gate, the sidecar would start on every deploy. |
| A22 | T12-c1, T12-c2, pre-flight T12 | "List caps. For example 200 items" | `list_tasks`: ≤ 200 tasks within a 100k-char budget, with `truncated`, and no paging. `get_calendar`: ≤ 400 items within the same budget, with `truncated` plus a hint. A date-only `to` is inclusive (the next day 00:00), and the range is ≤ 31 days. | The ≈150k-char result limit binds. A `from=to` single day must not be an inverted range. |
| A23 | T14 | `move_task_on_board`: "`position` (1-based, clamped)" | `position` is optional: with no `position`/`before`/`after`, the task goes to the bottom of the column. The output's `column` is `null` when the task isn't on the board (completed or archived). Giving two of `position`, `before` and `after` → bad_request. | The SDK's raw-shape schema can't hold a cross-field refine. |
| A24 | P40, T7-c8 | Flag-off app "behaves exactly as before" (plan constraint; the spec is silent) | Always on, whatever the flag: the `sessionUserId` hardening (rejects `aud`, `typ` and `mt`), and the request-log redaction of `/oauth/*`, `/auth/google/callback`, `/mcp` and `/mcp/` query strings and of `?token=` on `/ws`. | The spec mandates the hardening unconditionally. `/ws?token=` was a pre-existing leak of the 30-day JWT. |
| A25 | E2 | Connected apps (not flag-gated in the spec) | `GET`/`DELETE /auth/connected-apps` and the Settings section are on even with the flag off. | The user can still see and revoke grants that predate turning MCP off. |

---

## 2. Decisions taken during build

Format: **id** — decision — *cost if wrong*. The order is: early calls, then pre-flight, then by
task. *(inferred)* marks a cost the sources didn't record.

**Early calls (before the ledger)**
- **E1** — PATCH `{pinned:false}` on an orphan (unkeyed, un-Started, not begun) deletes it and answers `200 {id, removed:true}`. — *The web's optimistic update must cope with a body that isn't a block (inferred).*
- **E2** — The Connected apps API and Settings section are registered even when MCP is off. — *An empty section shows to users who never use MCP (inferred).*
- **E3** — A hand-written fixed-window limiter (`mcp/rate-limit.ts`) replaces `@fastify/rate-limit`. — *We own its bugs (memory is pruned per window) (inferred).*
- **E4** — No `/oauth/revoke`; `GET`/`DELETE /mcp` → 405 `Allow: POST` behind the bearer. — *A client that expects RFC 7009 revoke or SSE gets 404/405 (inferred).*
- **E5** — The `MCP_IP_ALLOWLIST` default is only `160.79.104.0/21`, not the Claude API's `153.61.208.0/20`. — *If Claude's connector egress moves to the other range, `/mcp` 403s once the allowlist is on (inferred).*
- **E6** — New env vars `MCP_STATIC_CLIENT_ID` (static public client, OQ2 fallback) and `MCP_CLIENT_IP_HEADER` (verified client-IP header). — *Two more knobs to misconfigure (inferred).*
- **E7** — Caddy `:8081` stamps `X-NotReclaim-Surface: public` (and `X-NotReclaim-Client-IP`). The server gate keys on the stamp. `:8080` strips both. — *If something other than `:8081` can set the stamp, the gate can be bypassed (inferred).*
- **E8** — The `mcp-ingress` sidecar runs only under compose profile `mcp`. — *The owner forgets `COMPOSE_PROFILES=mcp` and the connector is silently down (inferred).*
- **E9** — Multi-commit tasks were accepted (no squash): the no-history-rewriting constraint outranks one-commit-per-task. — *A noisier log.*
- **E10** — `unpin_block` keeps `destructiveHint:false` (spec table marks it I), though mode `removed` deletes the row and its Google event. — *Claude asks less before unpinning; removal only hands time back to the planner.*

**Pre-flight (implementer-changing rulings)**
- **P2** — T1 asserts the lock rule through `built.withUserLock.held()` inside a custom replan; no copy of a probe. — *negligible.*
- **P3** — T16 also commits `packages/web/src/api/client.test.ts`. — *A red next task.*
- **P5** — The lock-rule assertion is `expect(probe.heldAtReplan).toEqual([0])`, not the vacuous `.every(...)`. — *Lock regressions slip through.*
- **P6** — MCP task tools pass assembled bodies through `createTaskSchema`/`updateTaskSchema.parse` with `Z` ISO strings; ZodError → `validation_error`. — *An MCP write could store `minChunk > maxChunk`.*
- **P7** — `pin_task` computes remaining time with `withSpent`, with no duplicated spent logic. — *negligible.*
- **P9** — Block services (`createPinnedBlock`/`updateBlock`) emit `announceBlockWrite` after the lock; this **supersedes** check-row 30 ("route bodies emit it"). — *Double emit (harmless).*
- **P10** — `updateBlock`'s function form evaluates `fn(peek)` in a try/catch only to decide the token prefetch; the locked evaluation is authoritative. — *A needless token lookup or a spurious early error.*
- **P12** — Every `MCP_*` var that is blank after trim counts as unset (its default applies). An empty `client_id` is rejected before the static-client comparison. — *A dead connector on deploy, or CIMD bypassed.*
- **P15** — Refreshed access tokens use `config.resource`; a refresh `resource` that differs → `invalid_grant`. — *A 401 loop.*
- **P17** — `revokeGrantForUser` stamps `revokedAt` and deletes the grant's tokens. — *Hashed tokens linger after Revoke.*
- **P18** — The T17 Path B script runs `createAuthCode` → `redeemAuthCode` → `createGrant`. — *A wasted live check.*
- **P19** — The Google callback catches exchange errors, a missing `code` and `?error=`, and renders the HTML error page. — *A JSON 409 blob on the public host.*
- **P20** — The test identity is settable per call (`setIdentity`) so `issueTokens` can sign in as another user. — *The T16 cross-user test stalls.*
- **P22** — *Superseded by T10-M1.* Originally: always 401 without the IP header, 429 only per IP; IP allowlist before both limiters (that order stands). — *Duet locked out by junk traffic.*
- **P23** — Caddy `:8081` sets `trusted_proxies` + strict XFF and stamps `X-NotReclaim-Client-IP {client_ip}`. Set `MCP_CLIENT_IP_HEADER` only after the live check. — *An allowlist bypass via spoofed XFF.*
- **P24** — `PUBLIC_PATHS` lives in `mcp/host-gate.ts`, kept in sync with Caddy. — *negligible.*
- **P25** — Authorize logs `{clientId, clientHost}`; public requests log a fixed allowlist of forwarding headers (never `authorization`/`cookie`). — *OQ2 and client-IP verification have no data.*
- **P27** — T9 commits `test/mcp/oauth-flow.ts`. — *T10 can't import it.*
- **P28** — Test helper `toolContext(built, userId='u1', replanWaitMs=50)` in `fakes.ts`. — *Direct tool calls don't typecheck.*
- **P29** — `registerMcpEndpoint(scope, ctx: ServiceContext, config)`, with ctx threaded from `registerPublicSurface`. — *negligible.*
- **P30** — `defineTool` logs errors that map to 500 before returning `isError`. — *Silent production failures.*
- **P31** — In board positions, `n` is the target column's length **without** the moving task. — *An off-by-one at the tail.*
- **P33** — `upcomingBlocks(ctx, taskId)` is owned once (in `tools/read.ts`) and reused by placement. — *negligible.*
- **P34** — `awaitReplan`/`placementFor` stay exported from `tools/tasks.ts` (a smell, kept per plan). — *negligible.*
- **P40** — `sessionUserId` hardening and request-log redaction are always on, not flag-gated. — *Gating them re-opens token confusion.*
- **T1 (pre-flight)** — The two web unpin tests are characterisation/regression guards, not red TDD tests. — *none.*
- **T5 (pre-flight)** — A wrong PKCE verifier burns the code (redeem runs before PKCE, the spec's step order). — *n/a.*
- **T7 (pre-flight)** — A root `setNotFoundHandler` (flag on) answers 404 `{code:'not_found'}` without echoing the URL. — *Auth codes in logs.*
- **T8 (pre-flight)** — csrf/nonce compared with `timingSafeEqual`; exact-`client_id` pinning deferred (host-level for v1). — *A spoofed `client_name` on consent.*
- **T9 (pre-flight)** — Accept the replay-between-redeem-and-createGrant race (`grantId:null`, nothing revoked). — *A window of milliseconds.*
- **T10 (pre-flight)** — Commit `test/mcp/mcp-client.ts`; GET/DELETE → 405 is a recorded decision. — *see E4.*
- **T11 (pre-flight)** — The DST test expects seconds (`2026-03-08T03:30:00-04:00`); the board logic is ported into the server per spec, with a header naming the web source. — *A stalled task.*
- **T12 (pre-flight)** — Cap `get_calendar` items (400) with `truncated`; a date-only `to` is inclusive. — *An oversized result or a confusing error.*
- **T17 (pre-flight)** — Declare the `mcp-ts-state` volume. If Inspector's Path A fails on CORS, use Path B; add **no** CORS without an owner decision. — *Path A unverified locally.*
- **T2, T3, T4, T16 (pre-flight)** — Apply P5 (T2); P9 and P10 (T3); P12 (T4); P3, P17 and P20 (T16). Nothing beyond those rows.
- **No-change rows** — P1, P4, P8, P11, P13, P14, P16, P21, P26, P32, P35–P39, plus per-task rows T6, T13, T14 and T15: consistent as planned.

**Build (ledger)**
- **T3 carry** — Block services don't validate `start<end`; the T15 tools must, and the function-form retry plus "pinned:false on begun/Started → update" get tests. — *An inverted block stored.*
- **T7-c1** — `%zz` → Fastify `onBadUrl` 400, accepted as-is. — *none (nothing served or logged).*
- **T7-c2** — Public if stamped OR Host/X-Forwarded-Host names the public host (fail closed). — *Self-inflicted 404s on spoofed tailnet requests.*
- **T7-c3** — Redaction and limiter classify on the percent-decoded, normalized path; on decode failure, redact the whole query. — *Minor perf.*
- **T7-c8** — Also redact `?token=` on `/ws`. — *none.*
- **T7-I1/I2** (fix round) — Absolute-form targets are redacted and limited; canonical host comparison (`:443`/`:80`, trailing dot). — *Redaction or gate bypass.*
- **T7-I3** — `/oauth/token` is exempt from the global ceiling (A1). — *Token endpoint floodable without the IP header.*
- **T8 state cap** — 1024 → 4096 chars. — *A slightly larger tx token.*
- **T8 deny iss** — The deny redirect carries `iss` (A17). — *none.*
- **T9-c1** — DB failure → 500 `server_error` (A15). — *Claude retries instead of reconnecting.*
- **T9-c2** — Malformed replays are refused without revoking (A16). — *A leak signal from a malformed replay is missed.*
- **T10 note** — With `MCP_CLIENT_IP_HEADER` set, header-less `/mcp` and `/oauth/token` → 403. This supersedes T7's "shared `unknown` per-IP bucket" note. — *A misrouted proxy hop locks out Claude.*
- **T10-I1** — The query string on `/mcp` is redacted in logs (query-string bearers). — *Tokens in logs.*
- **T10-M1** — `/mcp` always answers 401, never 429 (A2). — *Unthrottled 401s (a cheap hash lookup each).*
- **T10-M3** — `defineTool` serializes a void result as `null`. — *none.*
- **T11-c1** — Partial ISO forms are rejected in the parse helper (A3). — *An odd-but-valid ISO form gets a clear error.*
- **T11 carry** — The board tool reports position by recomputing with `boardPosition`; schema `position` is `.int()`. — *A wrong reported position.*
- **T12-c1** — 100k-char budget + 200-count cap with `truncated`. — *Shorter lists.*
- **T12-c2** — No paging. — *A >200-task backlog can't be listed in one call.*
- **T12-c3** — `defineTool` moved to `mcp/tools/define.ts` to break the registry↔read cycle. — *One small refactor.*
- **T12 carry** — Status `all` includes archived; `from` without `to` = `from+7d`; an invalid stored tz is read as UTC. — *Surprising list contents.*
- **T14-I1** — A tie move is a no-op (A4); description wording and the completed/archived tool tests were folded in. — *none.*
- **T15-I1** — `move_block` refuses begun or Started blocks and past starts (A5). — *Duet can't extend a running block (the web drag still can).*
- **T15-M1** — `pin_task` guards `durationMs ≤ 0` → BadRequestError. — *none.*
- **T15-M2** — `pin_task` rejects `LEAVES_PLAN` tasks (A7). — *One extra call to reactivate first.*
- **T15-M3** — One shared `Placement` type and result helper in `tools/tasks.ts`. — *none.*
- **T16** — `ConnectedAppsSection` takes a `zone` prop instead of calling `useSettingsQuery`, to avoid the first-time-setup 404 observer loop. — *Prop threading.*
- **T17-I1** — Exact case-sensitive Caddy expression matcher (A9). — *none.*
- **T17-I1b** — MCP off + public stamp → 404 (A10). — *none.*
- **T17-I2** — The static-client fallback trigger was fixed so it can actually occur. — *The OQ2 fallback was dead.*
- **T17-M1–M7** — Docs and config: drop the false auto-deploy `.env` claim; `mcp-edge` network (A13); confirm `tag:mcp` on the Machines page; tailnet name = `WEB_CLIENT_URL`'s, with a re-registered node-suffix note; "shared bucket" wording is `/oauth/*` only; emergency stop = kill switch or remove `COMPOSE_PROFILES`; strip `X-NotReclaim-*` on `:8080`. — *Owner misconfigures from the docs.*
- **FW (final fix wave)** — doc M1 (`unpin_block` refuses only Started; `removed` only if not begun); doc M2 (an `MCP_PUBLIC_URL` mismatch gets its own troubleshooting entry); doc M3 (network-isolation wording); M4 `move_block` length cap (A6); T5 `Promise.all` → sequential awaits inside interactive transactions; T10 redaction also on the `/mcp/` prefix; T15 `unpin_block` wording for manual-tracking mode. — *none (pre-merge hygiene).*
- **FW-unpin** — `unpin_block` keeps `destructiveHint:false` (E10).

---

## 3. Follow-up tickets

Transcribed from the ledger; open as of `125dcf8` per the ledger. Items the final fix wave
closed are left out. Only items tagged *(verified)* were re-checked in code for this doc.

**Security**
- S1 — Web `/auth/google/callback` never validates OAuth state (`readState` returns `{}` when it's missing or invalid), which allows login-CSRF. With MCP public, `readState` also trusts any `JWT_SECRET` token with a top-level `st`. Require state, a purpose discriminator and cookie binding. *(owner note, pre-existing)* **Fixed in `fix/google-login-state`.**
- S2 — Revoke a user's MCP grants when their Google link goes away or changes. MCP sign-in needs a linked Google id, but nothing touches existing grants when it changes. *(verified: there is no unlink route today, only `GET /auth/google/link`, which can re-link a different `googleId`; added by the orchestrator, not in the ledger)*
- S3 — Validate the `MCP_ALLOWED_REDIRECT_URIS` scheme (https, or loopback http). Today only "absolute URL" is checked. *(verified)*
- S4 — Config errors echo the raw URL, userinfo included. Client-host entries aren't validated.
- S5 — Pin the exact CIMD `client_id` (e.g. `MCP_ALLOWED_CLIENT_IDS`) once the real one is logged (OQ2, A12).
- S6 — Bind Caddy's `:8080` site to the default network only. Today the sidecar can still reach `caddy:8080` over `mcp-edge`, and only `serve.json` limits it.
- S7 — Consent re-checks `tx.ru` but not `tx.rs` or the client host against live config. No CIMD in-flight dedupe or negative cache.
- S8 — `client_name`: strip bidi and control characters; truncation can split a surrogate pair.
- S9 — Revoke-vs-rotate race leaves inert tokens (serialize via a grant row lock). The `createGrant` code-link update is unconditional and should be conditional.
- S10 — The flag-off `basic404` still logs the full URL. Install the root not-found handler unconditionally. *(verified: `setNotFoundHandler` is only in `public-surface.ts`)*
- S11 — `replyEarly` destroys the socket on any `Upgrade` header; check for websocket specifically.
- S12 — Missing `Cache-Control: no-store` on the gate 404 and the root-hook 429 for `/oauth/token`.
- S13 — Logging: distinct warn reasons for a missing, unparseable or outside IP; `endpoint.ts` error logs as `{errName, errCode}` plus SDK `onerror`; `defineTool` logs via the app logger (no reqId); sample the flood logs (about 4 lines per rejected request).

**Data / scheduling**
- D1 — Legacy `sortOrder` ties (migration `DEFAULT 0`, no backfill): run a one-time backfill per user and column. — **fixed in fix/misc-followups** (migration `20261217000000_task_sort_order_ties`, plus atomic default `sortOrder` on concurrent creates).
- D2 — An `update_task` priority change should append to the target column (last+1), like a drag. — **fixed in fix/misc-followups** (ruling 2026-12-17, relayed by the coordinator: keep the place its sortOrder gives it; only a value already taken in the target column moves it to right after that task — enforced for every write in the task repository).
- D3 — The `pin_task` default (remaining time) path has no one-week cap, so a web-created task with `durationMs` > 1 week could pin a block longer than a week. — **fixed in fix/mcp-followups** (capped at `MAX_DURATION_MINUTES`; the default also leaves out running/Started-ahead/pinned time, counted like assemble's `coversTaskTime`).
- D4 — `delete_task` (like web `DELETE /tasks`) leaves the task's Google events behind. *(spec finding 8 / lost-edits ledger; inherited, not fixed)* — **already fixed on main** (8a4b611 → 2ac0d76: `deleteTask` → `owner-delete.ts` `deleteWithMirroredEvents`, failures recorded as `PendingGoogleDelete`); MCP failure/unmirrored tests added in fix/misc-followups.
- D5 — Purge used or expired OAuth auth codes, expired tokens, and old revoked grant rows. Add `grantId`/`userId` indexes. — **purge fixed in fix/mcp-followups** (`purgeExpired`, at start + every 24 h); the token `grantId` indexes are still open (no schema change).
- D6 — A `createGrant` 500 after redeem burns the code (the user reconnects). Document it or test it.
- D7 — `complete_task` re-stamps `completedAt` on repeat; keep it if already completed.
- D8 — `get_calendar` `unscheduled` is uncapped and outside the char budget. The always-one path can exceed the budget (no title max).
- D9 — Pre-existing orphan pinned rows (from before the unpin fix) aren't healed. *(T1 owner note)*
- D10 — In manual-tracking mode, a begun un-Started row after unpin may be swept. Check the `unpin_block` description against that.
- D11 — No refresh-retry grace: a lost token response looks like reuse and revokes the grant. *(spec: "no grace, revisit if it bites")*
- D12 — The board logic is duplicated between web `boardDnd`/`priorityBucket` and the server port. Extract a shared package.
- D13 — `unpin_block` records no "not here" marker (the planner's × does), but its description didn't say so. — **fixed in fix/mcp-followups** (description: the planner may pick the same time; behaviour kept, owner decision).
- D14 — One HTTP 400 on the first `/mcp` POST of every claude.ai connect, cause unknown (no headers or bodies logged). — **logging added in fix/mcp-followups** (`mcp transport rejected request`); likely an unsupported `mcp-protocol-version` on a pre-initialize request, not confirmed, not guess-fixed.

**UI**
- U1 — Any Settings child calling `useSettingsQuery`/`useTimezone` loops on the first-time-setup 404 path. Fix with `retryOnMount:false` or similar. *(owner note, pre-existing)* — **fixed in fix/misc-followups** (`useSettingsQuery` resolves the 404 to `null`; Connected apps reads `useTimezone()` again).
- U2 — Connected apps lists every grant with `revokedAt: null`, so a grant whose refresh token expired (idle > 30 d) still looks connected. Show expired grants distinctly, or hide them. *(verified in `oauth-repository.ts`; added by the orchestrator, not in the ledger)* — **fixed in fix/mcp-followups** (`expired: true`, "Expired — reconnect from Claude" + Remove).
- U3 — A revoke 404 doesn't refetch the list, and a concurrent revoke's error can be lost (per-call mutate callbacks).
- U4 — A long unbroken client name overflows the confirm span at 390 px (`min-w-0 break-words`).
- U5 — Minor polish: the PILL is a copy of the HabitRow pill; `queryKeys.connectedApps` naming.

**Tests**
- Test-1 — Missing tests: a 404-on-unpin test (T1 M2); HEAD/OPTIONS gate; stamped absolute-form → gate 404; the test fake's `mcp` override doesn't re-derive resource/publicHost.
- Test-2 — OAuth: pin the exact `generateAuthUrl` options with `toEqual`; verifyIdToken-rejection propagation; malformed replay of an already-used credential; 500-path log hygiene; the Pragma header; limiter bodies `{error:'invalid_request'}`; the misnamed "CIMD fetch failure" test; readTx vs web state; consent 415/413 return JSON.
- Test-3 — Bearer edge cases: lowercase scheme, duplicate headers, OPTIONS/HEAD, close cleanup, browser legs from an outside IP. The P22a test asserts scope only on the first line.
- Test-4 — Time: fall-overlap (later offset); negative priority; the invalid-date message under `reject` (check `isValid` first); `T24:00` rollover; same-column append fixtures.
- Test-5 — Tools: SDK input-schema rejection over transport (archived, 0/1.5/10081 minutes); ambiguous category; `update_task` with a foreign category; `get_calendar`/`list_tasks` cross-user; the habitId `unscheduled` branch; registration asserts `inputSchema`; budget tests measure wire text; no fractional-midpoint board test; post-write `not_found` on concurrent delete; a DST test for the block tools; calendar-event id as `blockId`; unpin when the block becomes Started while queued; `pin_task` with `start == now`.
- Test-6 — Web: prove the newest-first order of connected apps (same `createdAt` today).
- Test-7 — Test title "drops the query string on /oauth/*, /auth/google/callback and /mcp only" (`public-surface.test.ts:378`) is stale now that `/mcp/` and `/ws?token=` are covered.

**Code hygiene**
- H1 — Subtask routes take an unused `afterMutation` (could `Pick<ServiceContext,'deps'>`); comment the `built.deps` shallow copy; the route-local `announceBlockWrite` alias.
- H2 — `DATE_ONLY` duplicated in `read.ts`/`time.ts`; redundant settings reads (`withSpent`, task tools); `placementFor` exported but unused in T13.
- H3 — The `blocks.ts` module header comment is stale; "at a time" → "to a time" wording; chunk-order message names `minChunkMs`, not minutes.
- H4 — `reply.redirect` FSTDEP021 deprecation noise (from T8).
- H5 — The google `FakeGoogleClient` identity stub ignores its args.

**Docs**
- Doc-1 — `docs/deploy/mcp-connector.md` ~:432 ("check the host, the scheme, and that there's no path"): a wrong scheme or a path fails **startup**; it isn't a mismatch.
- Doc-2 — The `docker/Caddyfile` `:8081` comment "reachable only from mcp-ingress" is stale (the reviewer's final-re-review nit).
- Doc-3 — With `MCP_CLIENT_IP_HEADER` set, header-less requests get 403 (A20). Make sure the troubleshooting doc says so. The doc names only `/%6Dcp` as an encoded alias; add `/oauth%2Ftoken`.
- Doc-4 — Document that loopback http redirect URIs mean only `localhost`/`127.0.0.1`. Document orphan-unpin ignoring the time fields (T1 M1).

---

## 4. Owner live checks still unverified

**Verified locally (T17):**
- Path B with the MCP Inspector CLI: all 14 tools, WS events, and revoke → 401.
- Path A only as far as the Google redirect.
- The sidecar was never run.

**Still unverified:**
1. Google sign-in → consent → token on the real claude.ai flow, end to end.
2. The sidecar at runtime: `TS_CERT_DOMAIN` in `serve.json`, userspace mode in the LXC, DNS from the sidecar to `caddy`, and Funnel on `:443`.
3. Which client IP Funnel forwards (what `X-NotReclaim-Client-IP` and the logged forwarding headers carry). Set `MCP_CLIENT_IP_HEADER` and turn on the allowlist only after this.
4. Claude's real CIMD `client_id` URL, read from the `oauth authorize` log line. Then pin it (S5), or fall back to `MCP_STATIC_CLIENT_ID`.
5. That Duet actually uses the account's custom connectors.
6. That an open planner updates live in a browser after a Duet write.
7. Revoking from the Settings UI: Duet gets a 401 and is prompted to reconnect.
