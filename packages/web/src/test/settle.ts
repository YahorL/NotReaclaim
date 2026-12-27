import { act } from '@testing-library/react';
import { vi } from 'vitest';

/** Under fake timers: moves fake time on by `ms`, in one act. */
export async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/**
 * Under fake timers (setTimeout at least): lets the page's fetches answer and the renders they
 * cause settle, a round at a time — TanStack Query hands each answer over on a setTimeout(0), and
 * React renders what an act queued only when that act ends, so a render that starts another fetch
 * (a section mounting) needs another round. Takes 10 ms of fake time a round. Replaces
 * findBy/waitFor, whose 1 s window a loaded machine can overrun (and which would wait on a faked
 * setTimeout), and any wall-clock wait.
 */
export async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) await advance(10);
}
