# Google OAuth setup for NotReclaim (Tailscale)

In Google Cloud Console → APIs & Services:

1. **OAuth consent screen**
   - User type: External. Keep publishing status **Testing**.
   - Add your Google account under **Test users** (Calendar scopes work for test users
     without Google verification while in Testing).
   - Scopes: the Calendar scope(s) the app already requests.

2. **Credentials → Create OAuth client ID → Web application**
   - **Authorized JavaScript origins:** `https://<machine>.<tailnet>.ts.net`
   - **Authorized redirect URIs:** `https://<machine>.<tailnet>.ts.net/auth/google/callback`
   - Copy the **Client ID** and **Client secret** into `.env`
     (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`).

3. Set in `.env`:
       GOOGLE_REDIRECT_URI=https://<machine>.<tailnet>.ts.net/auth/google/callback
       WEB_CLIENT_URL=https://<machine>.<tailnet>.ts.net
   then `docker compose up -d` to apply.

Notes
- `*.ts.net` is a real HTTPS host, which Google accepts as a redirect URI. (If Google ever
  rejects it, fall back to Tailscale Funnel + a custom domain.)
- The sign-in is bound to the browser that started it: `GET /auth/google` (or
  `/auth/google/link`) sets a 10-minute nonce cookie (HttpOnly, SameSite=Lax, `Path=/`, no
  `Domain`; named `__Host-nr_google_oauth` and Secure when `GOOGLE_REDIRECT_URI` is https, plain
  `nr_google_oauth` over http) whose value is signed into the OAuth `state`, and
  `/auth/google/callback` refuses a state without the matching cookie (`#error=invalid_state`).
  So `GOOGLE_REDIRECT_URI` must be on the same host the web app is served from (same origin
  behind Caddy). In local dev the cookie is set through the Vite proxy on `localhost:5173` and
  read on `localhost:3000`: that works because cookies ignore the port, but only if both use
  `localhost` (not one `127.0.0.1`).
- The `__Host-` prefix is what stops a sibling machine from planting the cookie. The Public
  Suffix List lists only `ts.net` and `*.c.ts.net`, so `<tailnet>.ts.net` is an ordinary
  registrable domain: any other node of the tailnet (including an app exposed with Funnel) could
  set `Domain=<tailnet>.ts.net; Path=/auth/google/callback` with its own nonce, which the browser
  would send ahead of ours. Browsers accept a `__Host-` cookie only when the host itself sets it,
  Secure, with `Path=/` and no `Domain`, and the callback trusts no other name (and refuses a
  request carrying the name twice). The price of `Path=/` is that the cookie rides along on the
  app's other same-origin requests while it lives — at most 10 minutes, and the callback clears
  it. Over plain http (local dev) there is no such protection.
- Signing in with Google finds the account by its Google id first. If none has it, it links by
  the verified Google email **only to an account with no password and no Google link yet** —
  what `admin create-user --google-only` makes, so that account's first Google sign-in links it.
  An account that has a password is never linked by sign-in (a password does not show that the
  address was proved: accounts registered before 2026-12-22 could take any, a later one relied
  on its invite reaching the right person, and linking one could
  hand a stranger's Google calendar to whoever registered that address): its owner signs in
  with the password and uses **Connect Google** in Settings. The refused sign-in lands on the sign-in page with
  `?error=google_email_taken`. If the browser still holds a signed-in session it lands in
  Settings instead, as `?googleError=google_email_taken`, whose message points to **Connect
  Google** there.
- Google is also how a new account proves its email address: signing up with Google needs an
  invite only in `invite` mode, while signing up with a password always needs an invite made for
  that exact address (`create-invite --email`). Such an invite does not prove the address: whoever
  reads the code and knows the address can register it, so send it privately with a short
  `--expires`. In `closed` mode nobody signs up either way, with
  or without an invite. NotReclaim sends no email of its own.
- Going public (REGISTRATION_MODE=open, many users) requires moving the consent screen to
  **In production** and passing Google verification (incl. a CASA assessment for Calendar).
