/** Shared by both maps: a refused link can end on either page. */
const ALREADY_LINKED = 'That Google account is already linked to another NotReclaim account.';

/**
 * Plain-language text for the codes `/auth/google/callback` sends back (via AuthCallback): on the
 * sign-in page when nobody is signed in, in Settings when a signed-in user's Google link failed.
 */
const SIGN_IN_ERRORS: Record<string, string> = {
  invalid_state: 'That sign-in expired or was started in another tab. Please try again.',
  access_denied: 'Google sign-in was cancelled.',
  google_error: "Google couldn't complete the sign-in. Please try again.",
  registration_closed: "There's no account for that Google address, and sign-ups are closed.",
  invalid_invite: "There's no account for that Google address yet. Creating one needs a valid invite.",
  email_unverified: "Your Google email address isn't verified, so it can't be used to sign in.",
  // A refused link lands here instead of Settings when AuthCallback finds no stored session.
  google_already_linked: ALREADY_LINKED,
  // A sign-in that raced another one for the same Google account and found no one holding it after.
  google_sign_in_conflict: 'That account changed while you were signing in. Please try again.',
};

/** The codes a link (`/auth/google/link`) can end with. */
const LINK_ERRORS: Record<string, string> = {
  invalid_state: 'That Google connection expired or was started in another tab. Please try again.',
  access_denied: 'Connecting Google was cancelled.',
  google_error: "Google couldn't complete the connection. Please try again.",
  google_already_linked: ALREADY_LINKED,
};

function messageFor(map: Record<string, string>, code: string | null, fallback: string): string | null {
  if (!code) return null;
  return Object.hasOwn(map, code) ? map[code]! : fallback;
}

/** The sign-in page's message for a `?error=` code; null without one, a generic line for an unknown one. */
export function googleSignInErrorMessage(code: string | null): string | null {
  return messageFor(SIGN_IN_ERRORS, code, "Sign-in didn't complete. Please try again.");
}

/** Settings' message for a failed Google link (`?googleError=`); null without one, a generic line for an unknown one. */
export function googleLinkErrorMessage(code: string | null): string | null {
  return messageFor(LINK_ERRORS, code, "Connecting Google didn't complete. Please try again.");
}
