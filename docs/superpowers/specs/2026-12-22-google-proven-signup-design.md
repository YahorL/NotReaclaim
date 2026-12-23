# Google-proven sign-up and a login limit — design

**Date:** 2026-12-22
**Status:** built. The owner approved the approach (Google proves the address, no mail service).

## Intent

Before registration is ever opened, close two gaps:

- **Registering under someone else's address.** `POST /auth/register` took any address unproved. Since 2026-12-19 this no longer leads to the real owner's calendar (a Google sign-in never links to an account with a password), but it locked the owner out until an admin stepped in.
- **Guessing passwords.** `POST /auth/login` had no limit.

Production runs `REGISTRATION_MODE=closed`. Existing users sign in as before; the only change they can meet is the login limit.

## Approaches

| Approach | Verdict |
|---|---|
| **Google proves the address.** A Google sign-up already requires Google's `email_verified`. A password sign-up needs an invite an admin made for that address, which vouches for it but does not prove it. | **Chosen.** Nothing new to run. |
| **Confirmation emails.** | Rejected for now: needs a mail provider and its credentials on the server, and sign-up would depend on mail being delivered. |

## Sign-up

| Mode | Google | Password |
|---|---|---|
| `closed` | refused, `registration_closed` | refused, `registration_closed` |
| `invite` | any valid invite, bound to this address or not | an invite bound to this address |
| `open` | no invite | an invite bound to this address |

- **The invite is a voucher.** A bound invite does not prove the address: it relies on the admin having sent the code to the right person, and on nobody else having read it. So branch 2 of the Google sign-in keeps its rule: link by email only to an account with no password and no Google link.
- **A refused code is never spent.** The bound-address condition is part of the single `UPDATE` in `tryConsume` (`requireBoundEmail`), so there is no gap between check and use, and an unbound code still works for a Google sign-up afterwards. The comparison ignores case; the admin CLI stores the address trimmed and in lower case.
- **One refusal for every reason:** `403 bound_invite_required`, whether the code is missing, unbound, for another address, expired, used or unknown. The reasons are not told apart, so a code cannot be probed. The message states the rule and what Google sign-up needs in the current mode. It is a new code because `invalid_invite` keeps its meaning for the Google callback.
- **Adding a password later** still works for an account made with Google (`POST /auth/set-password`).
- **`PATCH /auth/email` is removed.** It let a signed-in user claim any address unproved, and the web app never called it.

## Login limit

- **Rule:** 10 attempts per 15 minutes per normalized email. The window starts at the first attempt and is not extended by later ones. Over the limit: `429 too_many_attempts` with `Retry-After`, even for the right password. A successful sign-in clears the count.
- **Counted before anything is awaited**, so parallel requests cannot slip past, and before the account lookup, so an unknown address is counted and answered like a known one. An address that fails validation (such as one with spaces around it) gets a 400 and is neither counted nor checked.
- **Per address, not per IP.** The server sits behind Caddy with no trusted client address, so every request seems to come from the proxy.
- **In memory, per app instance.** A restart clears the counts. It uses the limiter the MCP surface already had, now `packages/server/src/rate-limit.ts`; MCP behaviour is unchanged.
- **Bounded memory.** Keys are SHA-256 hashes, so their size is fixed. At most 100,000 addresses are counted (some 20 MB). At the cap, a new address pushes out the oldest window. An attacker can use that to clear a count, at 100,000 requests for every 10 further guesses. Refusing new addresses at the cap would be worse: one flood would block password sign-in for everybody.

**Accepted trade-off:** anyone can block password sign-in for an address for 15 minutes at a time. Google sign-in keeps working for a connected account, and sessions already signed in are unaffected. `admin set-password` does not lift a block: the CLI is another process and the counts are in the server's memory. It ends with the window or a server restart.

## Web

- **Register:** the invite code comes first because both ways use it, then "Sign up with Google" as the main button, then the password form under a line saying that, when sign-ups are open, it needs an invite made for the address. Enter in the invite field starts the Google sign-up. The page does not know the registration mode, so the wording has to hold in all three. The code travels to Google in the signed state, as the server already supported (`GET /auth/google?invite=`). The request log redacts it.
- **Sign in:** the 429 message is shown where a wrong password is. Both screens say so when Google could not be started.

## Non-goals

- Sending email of any kind, including self-service password reset (an admin uses `set-password`).
- Per-IP limits.
- Changing an account's email.

## Known and left open

- `POST /auth/register` answers `409 email_taken` before it looks at the invite, so outside `closed` mode it tells whether an address has an account.
- `POST /auth/login` answers faster for an address without a password account, because no hash is checked, so timing tells whether there is one. The status, body and limit are the same.
- Accounts registered before this change were never checked.
- **The invite code is readable on its way through Google.** The OAuth `state` is signed, not encrypted, so the code can be read from the accounts.google.com URL and can stay in that browser's history. The server's request log redacts the code, but Caddy may log the request address, code included, when the server is down (not verified).
- **A leaked invite is not safe, bound or not.** While sign-ups are not closed, anyone who reads an unspent bound code and knows the address can use `POST /auth/register` to make a password account under that address, if none exists yet. That shuts the real owner out of signing up. An unbound code only gives its reader an account under their own Google address. So send a code privately to its owner and always set a short `--expires`.
- **An accepted invite can be spent without an account.** The code is consumed before the account is created, so a create that then fails (the address or Google account taken meanwhile, a database error) costs one use. The admin issues a new one.
- `POST /auth/set-password` does not ask for the current password, and changing a password (there or with the admin CLI) does not end existing sessions, which last up to 30 days.
