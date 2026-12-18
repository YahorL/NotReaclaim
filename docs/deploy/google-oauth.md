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
  `/auth/google/link`) sets a 10-minute nonce cookie (HttpOnly, SameSite=Lax,
  `Path=/auth/google`; `__Secure-` and Secure when `GOOGLE_REDIRECT_URI` is https) whose value
  is signed into the OAuth `state`, and `/auth/google/callback` refuses a state without the
  matching cookie (`#error=invalid_state`). So `GOOGLE_REDIRECT_URI` must be on the same host
  the web app is served from (same origin behind Caddy). In local dev the cookie is set through
  the Vite proxy on `localhost:5173` and read on `localhost:3000`: that works because cookies
  ignore the port, but only if both use `localhost` (not one `127.0.0.1`).
- The cookie uses a narrow path, so it can't have the `__Host-` prefix. That is fine on
  `*.ts.net`: `ts.net` is on the Public Suffix List, so a sibling machine can't plant a cookie
  on your host.
- Going public (REGISTRATION_MODE=open, many users) requires moving the consent screen to
  **In production** and passing Google verification (incl. a CASA assessment for Calendar).
