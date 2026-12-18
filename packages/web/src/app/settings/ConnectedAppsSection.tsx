import { useState } from 'react';
import { useConnectedAppsQuery, useRevokeConnectedAppMutation } from '../../api/queries';
import type { ConnectedApp } from '../../api/types';
import { saveErrorText } from '../lib/saveError';
import { CAPS_LABEL, DANGER_TEXT_BTN } from '../forms/controls';

// The HabitRow confirm pill (36px glass pill; coarse pointers get the 44px target).
const PILL = 'btn-glass h-9 shrink-0 rounded-pill px-3.5 text-[13px] coarse:h-11';

const EMPTY = 'No apps are connected. Add NotReclaim as a custom connector in Claude to connect one.';

/** "Nov 27, 2026" in `zone` (settings.timezone, like every other time in the app). */
function formatDate(iso: string, zone: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(iso));
}

/**
 * Settings → Connected apps: the OAuth grants an MCP client (Claude) holds, each with an inline
 * confirm-then-Revoke. Revoking deletes the grant's tokens server-side, so it stops at once. A grant
 * whose refresh token has expired (`expired`: idle past 30 days, kept until the server purges it)
 * says to reconnect from Claude and has Remove instead: the same DELETE, at once, since nothing of it
 * works any more.
 *
 * `zone` (the resolved settings.timezone) comes from the Settings page rather than `useTimezone()`:
 * a second settings-query observer mounting while that query is in its first-time-setup 404 error
 * refetches it, which flips the page back to "Loading…", unmounts this section, and loops.
 */
export function ConnectedAppsSection({ zone }: { zone: string }) {
  const appsQ = useConnectedAppsQuery();
  const revokeM = useRevokeConnectedAppMutation();
  // Keyed by grant id: two grants can share a client name.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);

  const revoke = (app: ConnectedApp) => {
    setFailed(null);
    revokeM.mutate(app.id, {
      onSuccess: () => setConfirmingId(null),
      onError: (err) => setFailed({ id: app.id, message: saveErrorText(err) }),
    });
  };
  const cancel = () => { setConfirmingId(null); setFailed(null); };

  const apps = appsQ.data;

  return (
    <section data-testid="connected-apps-section" aria-labelledby="connected-apps-caption" className="glass flex flex-col gap-4 rounded-panel px-[22px] py-5">
      <h2 id="connected-apps-caption" className={CAPS_LABEL}>Connected apps</h2>
      {appsQ.isError ? (
        <p className="text-[13px] text-danger">Couldn't load connected apps.</p>
      ) : apps === undefined ? (
        <p className="text-[13px] text-fg-2">Loading…</p>
      ) : apps.length === 0 ? (
        <p className="text-[13px] text-fg-2">{EMPTY}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {apps.map((app) => {
            const confirming = confirmingId === app.id;
            const pending = revokeM.isPending && revokeM.variables === app.id;
            return (
              <li key={app.id} data-testid="connected-app" className="flex flex-col gap-2.5 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[15px] font-medium">{app.clientName}</span>
                    <span className="truncate text-[13px] text-fg-2">{app.clientHost}</span>
                  </div>
                  {app.expired ? (
                    <button type="button" disabled={pending} onClick={() => revoke(app)} className={`${DANGER_TEXT_BTN} shrink-0`}>
                      Remove
                    </button>
                  ) : !confirming && (
                    <button type="button" onClick={() => { setFailed(null); setConfirmingId(app.id); }} className={`${DANGER_TEXT_BTN} shrink-0`}>
                      Revoke
                    </button>
                  )}
                </div>
                {app.expired && <p className="text-[13px] text-danger">Expired — reconnect from Claude</p>}
                <div className="flex flex-wrap gap-x-3 text-[12px] text-fg-2">
                  <span>Connected {formatDate(app.createdAt, zone)}</span>
                  <span>Last used {app.lastUsedAt ? formatDate(app.lastUsedAt, zone) : 'never'}</span>
                </div>
                {confirming && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                    <span className="px-1 text-fg-2">Revoke access for {app.clientName}? It stops working immediately.</span>
                    <span className="flex gap-1.5">
                      <button type="button" disabled={pending} onClick={() => revoke(app)} className={`${PILL} text-danger disabled:opacity-40`}>Revoke</button>
                      <button type="button" onClick={cancel} className={PILL}>Cancel</button>
                    </span>
                  </div>
                )}
                {failed?.id === app.id && <p role="alert" className="text-[13px] text-danger">{failed.message}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
