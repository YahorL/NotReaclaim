/**
 * Why a task block cannot be placed on a slot that has already ended while "Only count time after
 * I press Start" is on.
 *
 * In that mode the server's `GET /schedule` discards every un-started task block that has ended
 * (`manual-sweep.ts`, core `isDiscardableUnstarted`), so a block pinned to such a slot used to be
 * saved and then vanish on the next load. The server now refuses it (400); this refuses it up
 * front, with the reason, before anything is sent — for the click-to-create popover that also
 * keeps a new task from being created whose block is then refused.
 *
 * A mirror of core's `isDiscardableUnstarted`, minus one exception: the server keeps a block that
 * ended before manual tracking was switched on (`requireStartSince`), but that timestamp is the
 * server's own bookkeeping and never sent to the client (server `settings-routes.ts`
 * `publicSettings`). So this refuses slightly more than the server would — such a block would
 * survive but not count as time spent while manual tracking is on, which is what the text says
 * (so the one wording is true for both).
 *
 * Only `requireStartToTrack === true` refuses: with automatic tracking nothing sweeps and a
 * finished block is how you log work already done; with settings still loading (or failing) the
 * server's refusal is the backstop.
 */
// Word for word the server's refusal (services/blocks.ts ENDED_SLOT_MESSAGE), so both read alike.
export const ENDED_SLOT_TEXT =
  'That time has already passed. With "Only count time after I press Start" on, a block there can\'t be counted. Pick a time that ends later.';

export function endedSlotRefusal({ endsAtMs, nowMs, requireStartToTrack }: {
  endsAtMs: number;
  nowMs: number;
  requireStartToTrack: boolean | undefined;
}): string | null {
  return requireStartToTrack === true && endsAtMs <= nowMs ? ENDED_SLOT_TEXT : null;
}
