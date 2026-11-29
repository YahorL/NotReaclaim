import { useGoogleStatusQuery } from '../../api/queries';

/** The note's words, shared with the planner's Re-plan feedback. */
export const GOOGLE_UNREACHABLE_TEXT = "Google Calendar can't be reached — changes will sync when it's back";

/**
 * A calm, non-blocking line while Google Calendar cannot be reached (owner decision 2026-11-28):
 * planning goes on in the app and changes are sent when Google answers again, so there is nothing
 * to do — unlike a broken connection, whose red banner asks for a reconnect and takes priority
 * (this note is hidden then). Self-clearing: the `google.status` WS event refetches the status.
 */
export function GoogleUnreachableNote() {
  const { data } = useGoogleStatusQuery();
  if (!data?.connected || data.brokenAt != null || data.unreachableSince == null) return null;
  return <GoogleUnreachableLine testId="google-unreachable-note" className="mx-3 mt-3 rounded-card px-4 py-2 md:mx-0 md:mt-0" />;
}

/** The note itself (also shown under the planner's Re-plan button after a plan made without Google). */
export function GoogleUnreachableLine({ testId, className = '' }: { testId: string; className?: string }) {
  return (
    <p data-testid={testId} role="status" className={`shrink-0 text-[13px] text-fg-2 ${className}`}>
      {GOOGLE_UNREACHABLE_TEXT}
    </p>
  );
}
