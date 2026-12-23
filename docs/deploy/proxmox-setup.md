# NotReclaim — Proxmox deployment handoff

Single-page runbook for standing up NotReclaim on a Proxmox host. Self-contained; links the
deeper runbooks (`tailscale.md`, `google-oauth.md`, `auto-deploy.md`) where useful.

## What you're deploying
A Docker Compose stack on one origin:
- **db** — `postgres:16`, data in a named volume `db-data`.
- **server** — Fastify API (built from the repo `Dockerfile`, target `server`). Runs
  `prisma migrate deploy` on start, then listens on container port 3000 (not published). It
  binds to all the container's interfaces (`HOST=0.0.0.0`, set by the image and the compose
  file) so Caddy can reach it over the compose network; outside a container the API binds to
  `127.0.0.1` unless `HOST` is set. Never add a `ports:` entry for `server`: Caddy is the only
  way in.
- **caddy** — serves the built React SPA and reverse-proxies the API on one origin. Published
  to **`127.0.0.1:8080`** only (host-local). Tailscale Serve fronts it with HTTPS.

No inbound ports are opened to the internet. Access is via Tailscale (`*.ts.net`, auto-HTTPS).
The repo is **public**, but contains no secrets — all secrets live in a git-ignored `.env` on
the host. Deployment is **pull-based**: the host polls `origin/main` and rebuilds when it moves.

## 0. Provision the container (Proxmox-specific)

You have two options. **A VM is the low-friction choice**; an LXC works but needs Docker-in-LXC
tweaks.

**Option A — VM (recommended):** Debian 12 or Ubuntu 22.04+ VM. 2 vCPU / 4 GB RAM / 20 GB disk
is plenty. Docker works out of the box. Skip the LXC caveats below.

**Option B — LXC container (what you asked for):**
- Use a **Debian 12 or Ubuntu** template (glibc-based). **Do not use Alpine** — the API uses
  `@node-rs/argon2` gnu prebuilt binaries that need glibc; the Docker image is
  `node:22-bookworm-slim` so the *container image* is fine regardless, but the host distro
  choice still matters least for Docker — the real constraint is Docker-in-LXC support below.
- Docker inside an unprivileged LXC needs nesting + keyctl. On the **Proxmox host**, edit
  `/etc/pve/lxc/<CTID>.conf` and add:
  ```
  features: nesting=1,keyctl=1
  ```
  (Or in the GUI: container → Options → Features → enable **Nesting** and **keyctl**.) Reboot
  the container. A privileged container also works but nesting+keyctl on unprivileged is the
  safer default. If `docker info` complains about overlay2/storage, that's the symptom of
  missing nesting.
- Resources: 2 cores / 4 GB / 20 GB disk.

Either way, the rest of the steps are identical and run **inside** the VM/LXC.

## 1. Install Docker (in the VM/LXC)
Install Docker Engine + the Compose plugin (Debian/Ubuntu):
```sh
curl -fsSL https://get.docker.com | sh
docker --version && docker compose version   # confirm both exist
```
Run the rest as root (or a user in the `docker` group).

## 2. Install + bring up Tailscale on the host
```sh
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up
tailscale status            # note this machine's name → <machine>.<tailnet>.ts.net
```
In the Tailscale **admin console**: enable **MagicDNS** and **HTTPS Certificates**
(Settings → Features). Full details: `docs/deploy/tailscale.md`.

## 3. Clone the repo where auto-deploy expects it
```sh
git clone https://github.com/YahorL/NotReaclaim.git /opt/notreclaim
cd /opt/notreclaim
chmod +x deploy/auto-deploy.sh
```
(If you clone elsewhere, you must edit `WorkingDirectory` + `ExecStart` in
`deploy/notreclaim-deploy.service`, or export `NOTRECLAIM_DIR` for the script.)

## 4. Create Google OAuth credentials
In Google Cloud Console (consent screen stays in **Testing**; add your Google account as a
test user). Create a **Web application** OAuth client with:
- **Authorized redirect URI:** `https://<machine>.<tailnet>.ts.net/auth/google/callback`
- **Authorized JS origin:** `https://<machine>.<tailnet>.ts.net`

Copy the Client ID + secret for the next step. Full details: `docs/deploy/google-oauth.md`.

## 5. Write `.env` (never committed)
```sh
cp .env.example .env
```
Then fill it in. Generate secrets:
```sh
openssl rand -hex 32      # JWT_SECRET
openssl rand -base64 32   # ENCRYPTION_KEY  (must decode to exactly 32 bytes)
openssl rand -hex 24      # POSTGRES_PASSWORD
```
Set in `.env`:
- `POSTGRES_PASSWORD` — generated above (compose builds `DATABASE_URL` from it).
- `JWT_SECRET`, `ENCRYPTION_KEY` — generated above.
- `REGISTRATION_MODE=closed` — keep closed; you bootstrap your own account via CLI (step 7).
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — from step 4.
- `GOOGLE_REDIRECT_URI=https://<machine>.<tailnet>.ts.net/auth/google/callback`
- `WEB_CLIENT_URL=https://<machine>.<tailnet>.ts.net`

## 6. Build and start the stack (once, by hand)
```sh
docker compose build        # first build is slow; later builds are layer-cached
docker compose up -d
docker compose ps           # db healthy, server up, caddy up
docker compose logs -f server   # confirm "prisma migrate deploy" ran and it's listening
```
The server runs migrations automatically on start, so the schema is created on first boot.

## 7. Publish over HTTPS via Tailscale + bootstrap the owner account
```sh
sudo tailscale serve --bg 8080
tailscale serve status      # expect https://<machine>.<tailnet>.ts.net → 127.0.0.1:8080
```
Create your owner account (registration is closed, so do it via the admin CLI inside the
server container). It asks for the password twice without echoing it (at least 10 characters,
the same rule as registering in the app):
```sh
docker compose exec server node packages/server/scripts/admin.mjs \
  create-user --email you@example.com --admin --timezone Europe/Berlin
```
`--timezone` (an IANA zone) is the account's starting time zone; it defaults to the server
process's own zone — normally `UTC` inside the container — and can be changed later in Settings.
From a script, pipe the password on stdin instead (`-T` disables the TTY so stdin is read):
```sh
printf '%s\n' "$OWNER_PASSWORD" | docker compose exec -T server node packages/server/scripts/admin.mjs \
  create-user --email you@example.com --admin
```
(`--password <p>` still works but prints a warning: it is visible in shell history and the
process list. `--google-only` creates an account without a password that links by email on
first Google sign-in.)

Then sign in with that password and use **Connect Google** in Settings for calendar sync.
"Sign in with Google" never takes over an account that has a password. To sign in with Google
only, create the account with `--google-only` instead (no password): its first Google sign-in
links it.

The CLI also has:
- `set-password --email <e>` — asks for (or reads from stdin) a new password, same rules.
- `delete-user --email <e> [--yes]` — shows the user and how many tasks, habits, blocks,
  calendar events and issued invite codes go with it, then asks you to type the email again
  (`--yes` skips that and is required when not on a terminal). It refuses to delete the last
  admin. It removes only NotReclaim's data: events already in the user's Google Calendar are
  NOT deleted and the Google grant is NOT revoked (the user can remove it at
  https://myaccount.google.com/permissions). Sessions the user is already signed in with are
  not ended: their requests fail until the session token expires.
- `create-invite [--email <invitee>] [--by <issuer email>] [--max-uses <n>] [--expires <date>]` —
  `--email` binds the code to that invitee; without it the code works only for a Google sign-up,
  since a password sign-up needs an invite made for its exact address. No code works while
  `REGISTRATION_MODE=closed`. `--by` names the issuing user (default: the oldest admin).
  Send a code privately to its owner and always set a short `--expires`: neither kind is safe to
  leak. Whoever reads an unspent `--email` code and knows the address can make a password account
  under that address, if it has none yet, and so shut its owner out of signing up. Whoever reads
  one without an email can only make an account under their own Google address.

Run it with `help` for usage; a bad invocation prints usage and exits 2.

Now browse to `https://<machine>.<tailnet>.ts.net` from any device on your tailnet and log in.

## 8. Enable auto-deploy (optional, recommended)
```sh
cp deploy/notreclaim-deploy.service /etc/systemd/system/
cp deploy/notreclaim-deploy.timer   /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now notreclaim-deploy.timer
```
The timer polls `origin/main` every ~3 min and, only when it moves, fast-forwards and rebuilds
(`docker compose up -d --build`). Your `.env` is never touched. Operate it:
```sh
systemctl list-timers notreclaim-deploy       # next/last run
journalctl -u notreclaim-deploy -f            # live deploy logs
systemctl start notreclaim-deploy.service     # deploy NOW
systemctl disable --now notreclaim-deploy.timer  # pause
```
Full details + the "no test gate" caveat: `docs/deploy/auto-deploy.md`.

## Checklist
- [ ] Container has glibc distro; if LXC, `nesting=1,keyctl=1` set + rebooted
- [ ] `docker` + `docker compose` both work
- [ ] Tailscale up; MagicDNS + HTTPS certs enabled in admin console
- [ ] Repo cloned to `/opt/notreclaim`
- [ ] Google OAuth client created with the `.ts.net` redirect URI
- [ ] `.env` filled (secrets generated; `REGISTRATION_MODE=closed`)
- [ ] `docker compose up -d` → db healthy, migrations ran, all three services up
- [ ] `tailscale serve --bg 8080` → HTTPS URL resolves
- [ ] Owner account created via admin CLI; login works in the browser
- [ ] Auto-deploy timer enabled (optional)

## Gotchas / notes
- **Caddyfile not validated on a real host yet** — if Caddy fails to start, run
  `docker compose exec caddy caddy validate --config /etc/caddy/Caddyfile` and report the
  error. The `/tasks` `/habits` `/settings` paths are deliberately content-negotiated (proxy
  API requests, serve the SPA on browser navigations) — don't "simplify" that matcher away.
- **Docker build not verified on this box** (no Docker on the dev machine). If `docker compose
  build` fails, the build order in `Dockerfile` is scheduler→db→core→google→server→web; surface
  the failing stage.
- **`*.ts.net` as a Google redirect** is a real HTTPS host and Google accepts it. If Google
  ever rejects it, fall back to Tailscale Funnel + a custom domain.
- **Going public later** (`REGISTRATION_MODE=open`):
  - Done (2026-12-22, `docs/superpowers/specs/2026-12-22-google-proven-signup-design.md`): nobody
    can register under just any address any more — Google proves it, or, for a password sign-up,
    an invite you made for that address vouches for it (it proves nothing: it relies on the code
    having reached the right person only); password sign-in is limited to 10 attempts per
    15 minutes per address; the unverified change-email route is gone.
  - Still open in the app:
    - No self-service password reset (you reset it with `set-password`).
    - No per-IP limits (the server sees only the proxy's address).
    - Anyone can block password sign-in for an address, 15 minutes at a time. `set-password` does
      not lift the block; it ends with the 15 minutes or a server restart.
    - Whether an address has an account can be found out: `POST /auth/register` says so
      (`email_taken`), and `POST /auth/login` answers slower for an address with a password.
    - Setting a new password in Settings does not ask for the current one, and no password change
      (Settings or `set-password`) ends existing sessions, which last up to 30 days.
    - An invite code used with Google is readable in the accounts.google.com URL, so it can stay in
      that browser's history. Caddy may also log the code in the request address when the server is
      down (not verified). `--email` does not make a leaked code safe (see `create-invite` in
      step 7): send it privately and always set a short `--expires`.
    - An accepted invite is spent even if creating the account then fails; issue a new one.
  - Accounts registered before 2026-12-22 were never checked: look through them before opening up.
  - Then switch `tailscale serve` → `tailscale funnel`, and have the Google consent screen in
    production (needs verification + CASA for Calendar scopes).
- **Backups:** the only stateful thing is the `db-data` volume. Back it up with
  `docker compose exec db pg_dump -U notreclaim notreclaim > backup.sql`.
