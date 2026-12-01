# Safety and hygiene batch — design

**Status:** built on `chore/hygiene` (base `4b51073`). No behaviour change is intended: production binds, serves and plans exactly as before.

> **Node version caveat.** Every gate in this batch (fresh `npm ci`, build, typecheck, all suites) ran on this dev machine's **Node 22**. The production image runs **Node 20** (`node:20-bookworm-slim`). The updated packages' declared `engines.node` all admit Node 20, but nothing here was run on Node 20 (§2).

## 1. The API's bind address

**Found.** `packages/server/src/server.ts` called `app.listen({ host: '0.0.0.0' })` unconditionally.

- **Production was already internal.** In `docker-compose.yml` the `server` service only `expose`s 3000. It has no `ports:` entry and sits on the default compose network only, so `caddy` and `db` can reach it but the host's LAN cannot.
- `caddy` is the only published port, on `127.0.0.1:8080`. Tailscale Serve fronts it.
- The MCP sidecar (`mcp-ingress`) shares only the `mcp-edge` network with Caddy, so it cannot reach `server:3000` directly.
- **The real exposure was local development.** `node packages/server/dist/server.js` listened on every interface of the dev machine. Anyone on the LAN could reach the API directly on :3000, bypassing the Vite proxy. A direct client could also send the ingress-stamp headers (`X-NotReclaim-Surface`, `X-NotReclaim-Client-IP`) that only Caddy's `:8081` site is supposed to set.

**Changed.**

- `loadServerConfig` reads `HOST` into `ServerConfig.host`, and `server.ts` listens on it.
  - A blank value counts as unset.
  - The default is `127.0.0.1`.
- `HOST=0.0.0.0` is set twice for the container, and both ship in the same commit as the code:
  - in the Dockerfile's `server` stage (`ENV HOST=0.0.0.0`);
  - in `docker-compose.yml` (a literal `HOST: "0.0.0.0"`, never interpolated from the host's shell or `.env`).
- The "listening" log line and the entrypoint's start line now name the host. After a deploy, `docker compose logs server` should show `0.0.0.0:3000`.
- The Vite proxy targets `http://localhost:3000`. On this machine, `localhost` resolves to `127.0.0.1` only, and a test listener on `127.0.0.1` answered through `http://localhost`.

**Not changed.** Caddy's bind, the compose networks, and the MCP ingress.

**The owner must change nothing on the host.** The new default only applies when `HOST` is absent, and the image and the compose file both set it. Verified by reading only: there is no Docker on the dev machine.

## 2. `npm audit`

The earlier report said 24 findings (9 moderate, 11 high, 4 critical). The fresh install at `4b51073` showed **23: 9 moderate, 11 high, 3 critical**. Of those, **10 are in production dependencies (`--omit=dev`): 5 moderate, 4 high, 1 critical**.

Only lockfile changes within the existing `package.json` ranges were taken, one group per commit. No `package.json` and no `overrides` changed. After each group, a fresh `npm ci`, the root build, the typecheck and every suite all passed.

| Commit | Packages | Where they ship |
|---|---|---|
| fast-uri | `fast-uri` 2.4.0→2.4.8 and 3.1.2→3.1.9 (Fastify 4 and ajv); the server's nested dev `ws` 8.18.0 deduped to 8.21.0 | server runtime (`ws`: test client only) |
| react-router | `react-router-dom` / `react-router` 6.30.4→6.30.6, `@remix-run/router` 1.23.3→1.23.4 | web bundle |
| CSS/build tooling | `postcss` 8.5.34, `postcss-selector-parser` 6.1.6, `nanoid` 3.3.20, `source-map-js` 1.3.0, `browserslist` 4.29.6, `caniuse-lite`, `baseline-browser-mapping` 2.11.41, `update-browserslist-db`, `electron-to-chromium`, `node-releases` | build only; the built CSS is byte-identical |
| form-data | `form-data` 4.0.5→4.0.6 (via jsdom) | tests only |

**Lockfile check.** Every lock entry that changed since `4b51073` was listed: 16 changed and 2 removed (`cssesc`, the nested `ws`), none added. Each one's `engines.node` admits Node 20, which is the image's `node:20-bookworm-slim`. The gates ran on this machine's Node 22, **not on Node 20**.

**Web bundle:**

- JS: 577.48 kB → 577.29 kB (gzip 179.46 → 179.36). The change comes from the react-router patch.
- CSS: 74.35 kB, unchanged and byte-identical.

**After the four commits:**

| | Moderate | High | Critical | Total |
|---|---|---|---|---|
| Full audit, before | 9 | 11 | 3 | 23 |
| Full audit, after | 7 | 4 | 3 | **14** |
| `--omit=dev`, before | 5 | 4 | 1 | 10 |
| `--omit=dev`, after | 5 | 3 | 1 | **9** |

When the four commits landed, `npm audit fix --dry-run` proposed nothing more.

**Later (2026-12-01):** a new critical advisory appeared for `cross-spawn` 7.0.0–7.0.6 (GHSA-ghv9-86vm-4v8m, command injection through Windows batch files). The audit is now **15 in full (7 moderate, 4 high, 4 critical) and 10 in production (5 moderate, 3 high, 2 critical)**. `npm audit fix` now proposes `cross-spawn` 7.1.0, which is inside the SDK's `^7.0.5`. It was deliberately not taken: the release is only days old (published 2026-11-28). See §2.1.

(The fast-uri commit message says "3.1.0->3.1.9"; it was 3.1.2→3.1.9.)

### 2.1 Remaining findings — deferred, owner to decide

Each of these needs a semver-major upgrade. The one exception is `uuid`, which needs a `google-auth-library` major.

"Reachable?" is judged from this app's own code. Where it rests on an advisory's title alone, the entry says so.

| Package (why) | Advisories | Reachable here? | Upgrade effort / risk |
|---|---|---|---|
| **`fast-jwt` 4.0.5** via `@fastify/jwt` 8 (runtime, critical) | 10, among them: iss validation; unknown `crit`; RSA-key algorithm confusion; `cacheKeyBuilder` collisions; empty HMAC secret with an async key resolver; unsigned JWTs with an empty key; `clockTolerance: Infinity`; claim validators skipped on an array payload; the verifier cache accepting expired tokens | **Largely no.** `app.ts` registers `@fastify/jwt` with only `{ secret: JWT_SECRET }` (HS256), and `loadServerConfig` refuses an empty secret. There is no RSA key, no key resolver, no `allowed*` claim validators and no `clockTolerance`, and the verifier cache is off (the `cache` option is never passed; checked in `fast-jwt/src/verifier.js`). The `crit` advisory is judged from its title only. | `@fastify/jwt` 9+ needs Fastify 5. It belongs with the Fastify upgrade. |
| **`fastify` 4.29.1** (runtime, high) + `find-my-way` | body / header / boolean-schema validation bypasses; Content-Type tab; async validation collision; root-primitive coercion; HTTP/2 trailer DoS; `sendWebStream` DoS; `request.host` / `request.protocol` spoofing via `X-Forwarded-*`; auth bypass through malformed URLs reaching encapsulated not-found handlers; find-my-way HTTP/2 DDoS | **Mostly no.** Routes validate with zod, not Fastify JSON schemas. The server does not use HTTP/2, `trustProxy`, `request.host`/`request.protocol` or web-stream replies. The MCP host gate reads raw `Host` / `X-Forwarded-Host` itself. **Probably no:** the not-found-handler bypass, which is judged from its title only. The app's only `setNotFoundHandler` (`mcp/public-surface.ts:107`) sits on the root instance, not inside the encapsulated MCP/OAuth scope. It returns a fixed `404 {code:'not_found'}` and reads no auth state, so reaching it hands nothing out. The advisory still deserves a full read before the upgrade decision. | 4.29.1 is the newest 4.x on npm. The end of life of Fastify 4 comes from Fastify's LTS policy and was not verified here. Moving to 5 also means plugin majors: `npm view` shows that `@fastify/jwt` 9, `@fastify/websocket` 11, `@fastify/cookie` 10 and `@fastify/formbody` 8 are the first releases on `fastify-plugin` ^5, the Fastify 5 line, while the installed versions are on ^4. It also means the v5 breaking changes (logger option, `reply.redirect` argument order, the type-provider shape), which are from memory and unverified. **Medium effort, medium risk.** The server suite (1082 tests) is the main safety net. This is the most valuable deferred upgrade. |
| **`zod` 3.25.76** (runtime, high) | memory exhaustion validating oversized constrained collections | **Low.** Fastify's default 1 MiB body limit bounds every request body. Some arrays in `schemas.ts` have no `.max()`. | zod 4 changes APIs (error format, `.strict()`/`.passthrough()`, string formats). `@modelcontextprotocol/sdk` 1.32.2 also uses zod 3, so upgrade together. **Medium.** |
| **`react-router`** 6.30.6 (web runtime, moderate) | open redirect via a backslash in `<Link>` / `useNavigate` (fixed only in 7.18.0); `deserializeErrors()` constructor injection in SSR hydration | **No.** Every `<Link>`/`<NavLink>`/`<Navigate>` target is a literal in-app path. Every `navigate()` target is a literal path too, except one: `AuthCallback.tsx:13` builds `/signin?error=${encodeURIComponent(err)}`, which has a fixed path and only an encoded query value. None takes its path from the URL or user input, and the app does no SSR hydration. | React Router 7 is a major (new package layout and future flags). **Medium.** |
| **`uuid`** 9.0.1 via `gaxios` 6.7.1 (runtime, moderate) | missing buffer bounds check in v3/v5/v6 when a `buf` is passed | **No.** gaxios calls only `v4()`, without a buffer. | Needs `google-auth-library` 10 (gaxios 7 drops uuid), which is a major for the Google package. **Low to medium.** |
| **`vite`** 5.4.21 + `esbuild` 0.21 (dev only) | dev-server path traversal / `fs.deny` / `fs.allow` bypasses; launch-editor (Windows); esbuild dev-server CORS | **Dev machine only.** `vite.config.ts` sets no `server.host`, so the dev server listens on localhost only. Nothing ships: the production SPA is static files served by Caddy. | Vite 6/7/8 are majors (Node and plugin-react requirements); the web build and the test runner both depend on it. **Medium.** Pair it with vitest. |
| **`vitest`** 1.6.1 + `vite-node` + `tinypool` (dev only, critical) | the Vitest UI server reads and executes arbitrary files; tinypool prototype-pollution gadgets | **No.** The UI server is never started (no `--ui`), and tinypool's options come from vitest, not from input. | vitest 2→5 are majors across every workspace's test config (~3800 tests). **Medium to high effort, low runtime risk.** |
| **`@fastify/jwt`** (moderate) | inherits `fast-jwt` | see `fast-jwt` | see `fast-jwt` |
| **`cross-spawn`** 7.0.6 via `@modelcontextprotocol/sdk` (runtime, critical) and vitest's `execa` (dev) | GHSA-ghv9-86vm-4v8m: command injection via Windows batch files | **No.** The server runs on Linux. Within the SDK only `client/stdio.js` imports `cross-spawn`, and the server imports only `server/mcp.js`, `server/streamableHttp.js` and `types.js` (grep of `packages/server/src`); it never uses the stdio client transport. | **Not a major:** 7.1.0 fits the existing range, so it is a lockfile-only update. **Take it in the next dependency pass**, once the release is no longer days old. |

### 2.2 Not taken

- **`overrides`** forcing patched transitive versions past a parent's declared range, e.g. `fast-jwt` 6 under `@fastify/jwt` 8. Not tested by the parent, so not "clearly safe".
- **`npm audit fix --force`**. It takes every major above at once.
- **Pins.** The server's exact pins (`@fastify/cookie`, `@fastify/formbody`, `@fastify/websocket`, `@modelcontextprotocol/sdk`, `luxon`) stay as they are.

## 3. The scheduler's tests are type-checked

`packages/scheduler` had no test tsconfig, so `npm run typecheck` skipped its tests.

- **Added** `packages/scheduler/tsconfig.test.json`, the same shape as core's, and a `typecheck` script. The root `typecheck` (`--workspaces --if-present`) picks the script up on its own.
- **Proved the wiring:** a planted type error in a scheduler test made the root `npm run typecheck` fail (exit 2). The plant was then removed.
- **Error found:** one, in a test only. The `for (const [d, max] of [[35, 30], …])` table in `placement.test.ts` destructures `number | undefined` under `noUncheckedIndexedAccess`. The table is now typed as `[number, number][]`.
- No scheduler source changed, and the package still has zero runtime dependencies.

## 4. Docs

- `CLAUDE.md`: the typecheck line now includes the scheduler. A new sentence on `HOST` follows the local run instructions.
- `docs/deploy/proxmox-setup.md`: the server binds `0.0.0.0` inside the container only, and must never get a `ports:` entry.
