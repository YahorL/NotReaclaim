# MCP connector (Claude Duet) over Tailscale Funnel

The MCP connector lets claude.ai (Claude Duet) read and change your NotReclaim tasks and
schedule. claude.ai calls it from Anthropic's servers, so it needs a **public** HTTPS endpoint.

That endpoint is a separate tailnet node, `notreclaim-mcp`. It's a `tailscale/tailscale`
sidecar in the compose stack (the `mcp-ingress` service, compose profile `mcp`), and it Funnels
`:443` to Caddy's internal `:8081` site.

The rest of the app stays tailnet-only, behind the host's `tailscale serve` on
`127.0.0.1:8080` (see [tailscale.md](tailscale.md)).

```
claude.ai ──HTTPS (Funnel)──▶ mcp-ingress (tag:mcp) ──▶ caddy:8081 ──▶ server:3000
                                                        path allowlist, else 404
```

## How it's kept public-but-narrow

Two layers enforce the path allowlist. Both serve only these eight paths, compared exactly and
case-sensitively. Anything else returns 404 before any auth.

- `/mcp`
- `/.well-known/oauth-protected-resource`
- `/.well-known/oauth-protected-resource/mcp`
- `/.well-known/oauth-authorization-server`
- `/oauth/authorize`
- `/oauth/google/callback`
- `/oauth/consent`
- `/oauth/token`

The two layers:

1. **Caddy `:8081`** (`docker/Caddyfile`) proxies only those paths. Its `@public` matcher
   compares the path exactly; it does not use Caddy's `path` matcher, which ignores case and
   cleans the path. So `/MCP`, `//mcp`, `/mcp/` and `/tasks/../mcp` are 404.
   - **The one nuance:** a percent-encoded spelling of an allowed path, such as `/%6Dcp`,
     decodes to the same path and is forwarded. That's harmless: it reaches the same route,
     and the server's gate compares the raw path, so it 404s there.

   On the way through it stamps two headers:
   - `X-NotReclaim-Surface: public`;
   - `X-NotReclaim-Client-IP`, the client address it saw.

   Both stamps *replace* any copy the client sent. The tailnet `:8080` site strips both, so
   only `:8081` ever sets them.

   `:8081` is only `expose`d, never published to the host. The sidecar sits on a dedicated
   `mcp-edge` network that it shares with Caddy alone, so it can't reach the server or the
   database directly, and its `serve.json` proxies only to `caddy:8081`. That is network
   separation, not a hard wall:
   - Caddy listens on all its interfaces, so `:8081` is also reachable from the default
     compose network.
   - The sidecar can reach Caddy's tailnet site `:8080` over `mcp-edge`. That site strips the
     ingress stamps, so a request there is never treated as public.
2. **The server's public-host gate** (`packages/server/src/mcp/host-gate.ts`, `PUBLIC_PATHS`).
   Any request stamped public, or addressed to the `MCP_PUBLIC_URL` host, is held to the same
   list.
   - **With the connector off** (`MCP_PUBLIC_URL` unset), the server answers any request
     stamped `X-NotReclaim-Surface: public` with 404. So a sidecar left running with a blank or
     mistyped `MCP_PUBLIC_URL` exposes nothing.

Keep the two lists in sync.

The connector is **off** unless `MCP_PUBLIC_URL` is set. Without it, the MCP and OAuth routes
are not registered at all.

### Signing in

Only an existing NotReclaim user whose **Google account is linked** can authorize. Sign-in is
via Google only: there's no password and no signup on the public surface. Every connection asks
for an explicit Approve on a consent page.

Tokens are opaque and stored hashed:

- access tokens last 1 h;
- refresh tokens rotate, and reusing an old one revokes the whole grant.

### Configuration

| Var (`.env`) | Default | Purpose |
|---|---|---|
| `COMPOSE_PROFILES` | — | `mcp` starts the `mcp-ingress` sidecar. |
| `TS_AUTHKEY_MCP` | — | Tailscale auth key for the sidecar, tagged `tag:mcp`. |
| `MCP_PUBLIC_URL` | unset (off) | `https://notreclaim-mcp.<tailnet>.ts.net`, an origin without a path. It must be https; plain http is accepted only for `localhost` and `127.0.0.1` (not `[::1]`), for local testing. |
| `MCP_ALLOWED_CLIENT_HOSTS` | `claude.ai` | Hosts a CIMD `client_id` URL may live on (comma-separated). |
| `MCP_ALLOWED_REDIRECT_URIS` | `https://claude.ai/api/mcp/auth_callback` | Exact OAuth redirect URI allowlist. |
| `MCP_STATIC_CLIENT_ID` | unset | Fallback for open question 2 (below). |
| `MCP_CLIENT_IP_HEADER` | unset | The header carrying the real client IP. Set it only after the [Client IP](#client-ip) check. |
| `MCP_IP_ALLOWLIST` | `160.79.104.0/21` | CIDRs allowed on `/mcp` and `/oauth/token`. Active **only** when `MCP_CLIENT_IP_HEADER` is set. |

A blank `MCP_*` value counts as unset, so its default applies. Compose always passes them all,
possibly empty. `.env.example` has the commented block.

## Owner one-time setup

### 1. Tailscale admin console

1. **Policy file** (Access controls). Add a tag and the `funnel` node attribute for it:

   ```jsonc
   "tagOwners": {
     "tag:mcp": ["autogroup:admin"],
   },
   "nodeAttrs": [
     { "target": ["tag:mcp"], "attr": ["funnel"] },
   ],
   ```

   Then make sure **no** grant or ACL rule lets `tag:mcp` reach anything. Funnel is inbound
   only, so the public node needs no outbound access.
   - Don't add any rule with `tag:mcp` as its source.
   - **Check for a catch-all source.** The default policy's allow-all rule (`"src": ["*"]`)
     *includes* tagged devices. If your policy still has it, narrow its `src` to
     `autogroup:member`. That group covers your users' devices but not tagged nodes, so
     `tag:mcp` drops out.
   - **Narrowing affects every tagged node.** Any *other* tagged nodes you have, such as
     servers, also lose their outbound access. List those tags as sources explicitly.
   - You *may* keep rules that let your own devices reach `tag:mcp`. That's inbound, which is
     harmless, and useful when your browser is on the tailnet during Connect (step 5).
2. **Auth key** (Settings → Keys → Generate auth key):
   - Tags: `tag:mcp`.
   - Reusable: off. Ephemeral: off. The node's state lives in the `mcp-ts-state` volume, so
     the key is used once: with `TS_AUTH_ONCE` (set in `docker-compose.yml`) later starts reuse
     that login. A new key is needed only if the volume is lost or the node is removed.
   - If device approval is on, pre-approve it.

   Copy the key; it's a secret.
3. MagicDNS and HTTPS certificates must already be on (see [tailscale.md](tailscale.md)).

### 2. `.env` on the host

Add the following, then run `docker compose up -d` yourself. The auto-deploy timer runs
compose only when `main` has moved, so it won't apply a `.env` change on its own.

```sh
COMPOSE_PROFILES=mcp
TS_AUTHKEY_MCP=tskey-auth-...
MCP_PUBLIC_URL=https://notreclaim-mcp.<tailnet>.ts.net
```

`<tailnet>` is the same tailnet name as in your existing `WEB_CLIENT_URL`
(`https://<machine>.<tailnet>.ts.net`).

**Confirm the node.** Open the admin console's **Machines** page.

- It should list `notreclaim-mcp` with the **`tag:mcp`** tag and the Funnel badge, not owned
  by your user.
- If it's untagged, or shows as yours, the auth key wasn't tagged. Remove the machine, create a
  tagged key, empty the `mcp-ts-state` volume and start again.
- Check the hostname exactly. A node that re-registers while an old `notreclaim-mcp` still
  exists comes up as **`notreclaim-mcp-1`** (and so on). `MCP_PUBLIC_URL` must match the name
  it actually got: delete the stale machine and re-register, or update `MCP_PUBLIC_URL`.

```sh
docker compose logs mcp-ingress | tail -50
```

Funnel DNS and the first certificate can take a few minutes.

### 3. Google Cloud Console

This uses the same OAuth client as [google-oauth.md](google-oauth.md). Under **Authorized
redirect URIs**, add:

```
https://notreclaim-mcp.<tailnet>.ts.net/oauth/google/callback
```

The MCP sign-in asks Google for your identity only: no Calendar scope, no offline access. Your
existing calendar link is never touched.

### 4. Off-tailnet check (live check 2)

Run this from a machine **not** on your tailnet, for example a phone hotspot with Tailscale
off. On a tailnet device, MagicDNS may resolve the name to the node's tailnet address, and
then you would not be testing Funnel.

```sh
H=https://notreclaim-mcp.<tailnet>.ts.net
curl -s "$H/.well-known/oauth-authorization-server"            # 200, JSON: "issuer":"$H", "client_id_metadata_document_supported":true
curl -s "$H/.well-known/oauth-protected-resource/mcp"          # 200, JSON: "resource":"$H/mcp"
curl -s -o /dev/null -w '%{http_code}\n' "$H/tasks"            # 404
curl -s -o /dev/null -w '%{http_code}\n' "$H/"                 # 404
curl -s -o /dev/null -w '%{http_code}\n' "$H/settings"         # 404
curl -si -X POST "$H/mcp" | grep -iE '^HTTP|^www-authenticate' # 401 and
#   WWW-Authenticate: Bearer resource_metadata="$H/.well-known/oauth-protected-resource/mcp", error="invalid_token"
```

Any 200 on `/tasks`, `/` or `/settings` means the allowlist is broken. Take the connector
offline with the [kill switch](#revoke) before going further.

- `docker compose stop mcp-ingress` alone is **not** enough. While `COMPOSE_PROFILES=mcp` is in
  `.env`, the next auto-deploy's `docker compose up -d` starts the sidecar again.
- Remove `COMPOSE_PROFILES` from `.env` too. Then do the [Client IP](#client-ip)
check while you're off-tailnet.

### 5. Add the connector in claude.ai

1. claude.ai → Settings → Connectors → **Add custom connector**.
2. URL: `https://notreclaim-mcp.<tailnet>.ts.net/mcp`. Leave **Advanced settings** empty,
   unless you need the open question 2 fallback.
3. **Connect.** Your browser opens NotReclaim's sign-in. Choose **Google**, using the account
   linked to your NotReclaim user, then **Approve** on the consent page. It names the app and
   your account.
4. Enable the connector for Duet.

### 6. Confirm

On the tailnet app, go to Settings → **Connected apps**. The new grant is listed with its
client name, when it was connected, and when it was last used. A grant whose refresh token has
expired (Claude idle for more than 30 days) stays listed as **Expired — reconnect from Claude**
with a **Remove** button until the daily housekeeping deletes it (see [Housekeeping](#housekeeping)).

### Live check 3 (after setup)

Have Duet do the following, with the planner open in another tab:

1. List your tasks and create one.
2. Pin it at a time, move the block, then unpin it.
3. Reorder a task on the Priorities board.

The planner updates live. Then revoke (below): Duet's next call gets a 401, and claude.ai
prompts you to reconnect.

## Client IP

`MCP_IP_ALLOWLIST` and the per-IP rate limits need the **real** client IP. Whether Funnel passes
it through is something to verify, not assume. Leave `MCP_CLIENT_IP_HEADER` unset until you
have checked.

### What the server logs

Every request on the public surface logs a `public surface request` line. It shows the
forwarding headers the server saw, plus the socket address:

- `x-forwarded-for`, `x-forwarded-host` and `tailscale-funnel-request`;
- the `x-notreclaim-*` stamps;
- `socketAddress`.

It never logs `authorization` or cookies.

```sh
docker compose logs server | grep '"public surface request"' | tail -5
```

### How Caddy fills the stamp

Caddy fills `x-notreclaim-client-ip` from `{client_ip}`. It trusts `X-Forwarded-For` only from
private (compose-network) peers, and parses that header strictly right to left. So the value is
the first address the sidecar itself saw, never one a client prepended. If the sidecar sends no
`X-Forwarded-For`, the value falls back to the sidecar's own private address.

### Procedure

1. From off-tailnet, note your real public IP. Any "what is my IP" service will do.
2. Make one request, for example
   `curl -s "$H/.well-known/oauth-authorization-server" >/dev/null`.
3. Find that request's `public surface request` line and compare `x-notreclaim-client-ip` with
   your IP.
4. Repeat the request with a **spoofed** forwarding header, claiming an address inside
   Anthropic's range:

   ```sh
   curl -s -H 'X-Forwarded-For: 160.79.104.1' "$H/.well-known/oauth-authorization-server" >/dev/null
   ```

   Check the logged `x-notreclaim-client-ip` again. It must still be **your** IP, not
   `160.79.104.1`. If the spoofed value shows up, a client can choose its own IP; leave the
   variable unset.
5. Decide:
   - **Both checks show your real IP.** Funnel forwards the client IP and doesn't trust a
     client-sent value. Add the line below to `.env`, then run `docker compose up -d`.

     ```sh
     MCP_CLIENT_IP_HEADER=x-notreclaim-client-ip
     ```
   - **Either check shows something else:** a private address (`172.x`, `10.x` or `192.168.x`,
     which is the sidecar), a tailnet `100.x` address, the spoofed value, or anything else that
     isn't yours. Leave the variable unset. The
     connector still works: without the header there's no IP allowlist, and `/oauth/*` gets
     only the global ceiling on its browser legs.

### Once it's set

- **Allowlist.** `/mcp` and `/oauth/token` accept only addresses in `MCP_IP_ALLOWLIST` (default
  `160.79.104.0/21`, Anthropic's outbound range). Everything else gets **403** and a
  `client ip outside MCP_IP_ALLOWLIST` warning in the log. A request that lacks the header
  entirely also gets 403 on those two paths.
- **Per-IP limits** (30/min per address) count `/oauth/*` requests only, all header-less ones
  in one shared bucket. `/mcp` is never rate-limited with 429: a bad token there is always a
  401.
- **Browser legs.** `/oauth/authorize`, `/oauth/google/callback` and `/oauth/consent` come from
  *your* browser, so they are never IP-allowlisted.
- **Verify** that Duet still works afterwards. If its calls start getting 403, check the
  `client ip outside MCP_IP_ALLOWLIST` lines. Compare the logged address with Anthropic's
  published egress ranges, then fix `MCP_IP_ALLOWLIST` or unset `MCP_CLIENT_IP_HEADER`.

## Open question 2: Claude's `client_id`

claude.ai is expected to identify itself with a Client ID Metadata Document (CIMD). Its
`client_id` is an https URL whose JSON names the client and its redirect URIs. The exact URL is
not documented beyond its `claude.ai` host.

### Pin it from the first real authorize

Every authorize logs the `client_id` (truncated) and its host:

```sh
docker compose logs server | grep '"oauth authorize"' | tail -5     # {"clientId":"https://claude.ai/…","clientHost":"claude.ai",…}
```

- **`clientHost` is `claude.ai`.** The default `MCP_ALLOWED_CLIENT_HOSTS` already fits. Set it
  explicitly in `.env` to pin it, for example `MCP_ALLOWED_CLIENT_HOSTS=claude.ai`. The
  allowlist matches hosts, not whole URLs.
- **It's another Anthropic host.** Add that host to `MCP_ALLOWED_CLIENT_HOSTS`.

If the authorize page says *"This app is not allowed to connect, or its client metadata could
not be loaded."*, find the matching `oauth client rejected` log line; its `reason` says why.

The redirect URI is checked twice:

- against `MCP_ALLOWED_REDIRECT_URIS`, giving *"This redirect_uri is not allowed."*;
- against the CIMD's own `redirect_uris`, giving *"This redirect_uri is not registered for the
  app."*

The authorize URL in your browser's address bar shows the `redirect_uri` Claude sent. Add it to
`MCP_ALLOWED_REDIRECT_URIS` only if it is a claude.ai URL.

### Fallback if Claude doesn't use CIMD

A client that doesn't use CIMD falls back to Dynamic Client Registration. NotReclaim
advertises no `registration_endpoint`, so in that case Connect fails inside claude.ai
**before** your browser is ever sent to `/oauth/authorize`.

The symptom is:

- Connect fails in claude.ai, **and**
- `docker compose logs server | grep '"oauth authorize"'` finds nothing for that attempt.

You may see the metadata requests in `public surface request` lines, but no authorize. Then:

1. Choose an id, for example `notreclaim-duet`. Set `MCP_STATIC_CLIENT_ID=notreclaim-duet` and
   run `docker compose up -d`.
2. In claude.ai, edit the connector (or re-add it) and enter the **same id** as the OAuth
   Client ID under **Advanced settings**. Leave the client secret empty: it is a public
   client.

The static client gets the same treatment as a CIMD client:

- the same `MCP_ALLOWED_REDIRECT_URIS` allowlist;
- PKCE S256;
- consent.

## Tools

The connector exposes 14 tools. All times are in your NotReclaim timezone, and every change
replans like the web app does.

| Tool | What it does |
|---|---|
| `list_tasks` | Lists tasks with priority, status, time spent and left, due date, category, subtasks, board position and next block. Filter: active (default), backlog, completed or all. |
| `get_task` | Returns one task with the same fields, plus its upcoming scheduled blocks. |
| `get_calendar` | Returns the schedule between two times: task and habit blocks, calendar events, blocked time, and what couldn't be fitted. |
| `create_task` | Adds a task with priority, duration, deadline, earliest start, category and split. NotReclaim schedules it. |
| `update_task` | Changes any task fields, including status (pending, backlog or completed). `null` clears dueBy, notBefore or category. |
| `complete_task` | Marks a task completed. A piece running now ends now. |
| `delete_task` | Deletes a task with its subtasks and blocks. |
| `add_subtask` | Adds a checklist item to a task. |
| `update_subtask` | Renames a checklist item and/or ticks it. |
| `delete_subtask` | Deletes a checklist item. |
| `move_task_on_board` | Moves a task on the Priorities board: to another priority column, within its column, or to or from backlog. |
| `pin_task` | Pins a block of a task at a fixed future time. The duration defaults to the time it has left that isn't already running or placed by hand (see below), at most one week. |
| `move_block` | Moves an upcoming task block to a new time, which pins it, as a planner drag does. |
| `unpin_block` | Hands a pinned task block back to auto-scheduling. A hand-placed one that hasn't begun is removed and re-planned; others just unpin. It doesn't mark the slot as unwanted, so the planner may pick the same time again. |

Habits, settings and calendar events are out of scope. A block that has begun or been started
is tracked time:

- `move_block` refuses a block that has begun or been started.
- `unpin_block` refuses only a started block. It unpins a begun one. With automatic tracking
  that block stays where it is; if you track time only for started blocks, the planner may
  move or clear it.
- `unpin_block` is not the planner's ×. The × records a "not here" marker, so the planner
  avoids that slot. Unpinning records none: the planner just chooses again and may pick the same
  time. Duet is told this, so it shouldn't promise that the time will be avoided.

`pin_task` without a duration pins the rest of the task, counted the way the planner counts it:
the task's duration, minus the time already spent, minus the full length of its blocks that
already cover time. Those are a started block that is running or still ahead (also one dragged
beyond the planning horizon), any other pinned block, and, with automatic tracking, an auto piece
that is running now. A running started block counts in full, because its elapsed part is not
"spent" until it ends. The block is at least 15 minutes and at most one week long. If nothing is
left that way, the tool refuses and says the time is already running or placed by hand; Duet can
then pass an explicit duration.

## Revoke

On the tailnet app, go to Settings → **Connected apps** → **Revoke**. The grant's access and
refresh tokens are deleted at once, so Duet's next call gets a 401 and claude.ai offers to
reconnect.

To take the whole connector offline (the kill switch):

1. Remove `COMPOSE_PROFILES=mcp` and `MCP_PUBLIC_URL` from `.env`.
2. Run `docker compose stop mcp-ingress`. Then run `docker compose up -d`; a running sidecar is
   not stopped just because its profile was removed.

## Housekeeping

The server deletes expired OAuth rows at start and then every 24 hours. It's best effort: a
failure logs `oauth housekeeping: purge failed` and the next run tries again; each run logs
`oauth housekeeping: expired rows purged` with counts per table. It deletes:

- revoked grants (their tokens were already deleted at Revoke);
- grants with no valid refresh token for more than 30 days, with their tokens. Until then they
  show in Connected apps as expired;
- authorization codes past their expiry, used or not;
- access tokens past their expiry;
- used (rotated) refresh tokens past their expiry. A used code or refresh token is kept until it
  expires, so a replay of it until then still revokes the grant.

## Troubleshooting

### Why did a request to `/mcp` get a 4xx?

A 4xx or 5xx that the MCP transport answers is logged as `mcp transport rejected request`
(`mcp transport failed request` for a 5xx). The line has the JSON-RPC error the server sent
(`rpcError.code`, `rpcError.message`), the request's `mcp-protocol-version`, `accept` and
`content-type` headers, `sessionIdSent` (whether an `mcp-session-id` header was sent, never its
value), and the JSON-RPC `methods` in the body. It never logs the `Authorization` header or
any tool arguments. A body the server can't read (bad JSON, wrong media type) logs
`mcp request rejected` with the same headers.

```sh
docker compose logs server | grep -E '"mcp (transport rejected|transport failed|request rejected)' | tail -5
```

Every claude.ai connect starts with one 400, after which `initialize` works. A likely cause is a
first request that isn't `initialize` and carries an `mcp-protocol-version` the SDK doesn't
support yet, which the SDK answers with `Unsupported protocol version`. The client then falls
back to `initialize`. This hasn't been confirmed; check the `rpcError.message` and
`protocolVersion` on that line. A `/mcp` request with a missing or bad token still always
gets a 401.

### Duet loops on 401, or says it needs to reconnect

Refresh tokens rotate. If claude.ai lost a refresh response and retries with the old token,
reuse detection revokes the whole grant, which is deliberate: it is what a stolen token looks
like. The log shows `oauth refresh token reused; grant revoked`. **Reconnect** the connector in
claude.ai. The old grant shows as gone in Connected apps.

### "This Google account is not linked to a NotReclaim user."

Sign in to NotReclaim on your tailnet and link Google in Settings first, using the same Google
account you chose here. Then connect again. The MCP sign-in never creates users and never
links accounts.

### The Connect page times out, but the off-tailnet curl check works

Your browser is probably on the tailnet. MagicDNS can resolve `notreclaim-mcp` to its tailnet
address, and the policy has no rule letting your device reach `tag:mcp`. There are two fixes:

- Add an inbound rule from your devices to `tag:mcp:443`. That's inbound only, so `tag:mcp`
  still has no outbound access.
- Or turn Tailscale off on that device for the Connect step.

### "This sign-in has expired or was started in another browser."

The sign-in is bound by a cookie to the browser that started it, and it expires. Start again
from claude.ai, and finish in the same browser.

### Every public path returns 404, including the metadata

`MCP_PUBLIC_URL` is unset or blank, so the routes aren't registered.

### The metadata answers, but names a different host, and Connect fails

`MCP_PUBLIC_URL` is set but doesn't match the Funnel host exactly. The public paths still
answer 200, but the metadata at `/.well-known/oauth-protected-resource` and
`/.well-known/oauth-authorization-server` names URLs on the wrong host, so claude.ai can't
complete Connect. Fix `MCP_PUBLIC_URL` in `.env`: check the host, the scheme, and that there's
no path. Then run `docker compose up -d`.

### 403 `{"error":"forbidden"}` on `/mcp` or `/oauth/token`

The IP allowlist is active. See [Client IP](#client-ip).

### 429 `{"error":"rate_limited"}` on `/oauth/*`

Too many requests in a minute; wait a minute.

- **Browser legs** (`/oauth/authorize`, `/oauth/google/callback`, `/oauth/consent`) share a
  global ceiling of 120/min. With `MCP_CLIENT_IP_HEADER` set, there's also a per-IP limit of
  30/min.
- **`/oauth/token`** is subject only to the per-IP limit, so it can 429 only when
  `MCP_CLIENT_IP_HEADER` is set.
- **`/mcp`** never answers 429.

### The connector can't reach the server at all

1. Check `docker compose ps mcp-ingress` and `docker compose logs mcp-ingress`. Look for auth key
   errors, and for whether the `funnel` attribute was granted.
2. Check that `COMPOSE_PROFILES=mcp` is in `.env`.
3. Check that the node shows the Funnel badge in the admin console.
