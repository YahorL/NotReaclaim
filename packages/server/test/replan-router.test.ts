import { describe, it, expect, vi } from 'vitest';
import { makeReplan } from '../src/replan-router.js';

const COUNTS = { created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };
const NOW = 1_700_000_000_000;

describe('makeReplan', () => {
  it('routes to Google reconcile when the user is connected', async () => {
    const reconcile = vi.fn(async () => COUNTS);
    const planLocally = vi.fn(async () => COUNTS);
    const replan = makeReplan({ reconcile, planLocally, isConnected: async () => true });
    await replan('u1', NOW);
    expect(reconcile).toHaveBeenCalledWith('u1', NOW, expect.any(Function)); // + the row-failure reporter
    expect(planLocally).not.toHaveBeenCalled();
  });

  it('routes to local planning when the user is not connected', async () => {
    const reconcile = vi.fn(async () => COUNTS);
    const planLocally = vi.fn(async () => COUNTS);
    const replan = makeReplan({ reconcile, planLocally, isConnected: async () => false });
    await replan('u1', NOW);
    expect(planLocally).toHaveBeenCalledWith('u1', NOW, expect.any(Function));
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe('makeReplan logs the rows a replan skipped', () => {
  type Report = Parameters<NonNullable<Parameters<Parameters<typeof makeReplan>[0]['reconcile']>[2]>>[0];

  function setup(run: (report: (f: Report) => void) => Record<string, number>, connected = true) {
    const warn = vi.fn();
    const impl = async (_u: string, _n: number, report: (f: Report) => void) => ({ ...COUNTS, ...run(report) });
    const replan = makeReplan({ reconcile: impl, planLocally: impl, isConnected: async () => connected, warn });
    return { replan, warn };
  }

  it('warns ONCE per replan with the user, the failed counts and the first error of each kind (name, message, status)', async () => {
    const googleError = Object.assign(new Error('Google API error 403: forbidden'), { name: 'GoogleApiError', status: 403 });
    const dbError = Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
    const { replan, warn } = setup((report) => {
      report({ kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: googleError });
      report({ kind: 'update', blockId: 'b2', engineKey: 'task:t2:0', error: new Error('second update failure, not logged') });
      report({ kind: 'create', blockId: null, engineKey: 'task:t3:0', error: dbError });
      return { updateFailed: 2, createFailed: 1 };
    });

    const result = await replan('u1', NOW);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({
      userId: 'u1',
      failed: { updateFailed: 2, createFailed: 1 },
      failures: [
        { kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: { name: 'GoogleApiError', message: 'Google API error 403: forbidden', status: 403 } },
        { kind: 'create', blockId: null, engineKey: 'task:t3:0', error: { name: 'Error', message: 'Foreign key constraint violated', code: 'P2003' } },
      ],
    }, 'replan skipped blocks that failed to save (retried next cycle)');
    // The result (sent to clients as-is) carries counts only.
    expect(result).toEqual({ ...COUNTS, updateFailed: 2, createFailed: 1 });
  });

  it('warns on the local path too, and for a failure that was counted without an error (an orphaned event)', async () => {
    const { replan, warn } = setup(() => ({ attachFailed: 1, pinnedFailed: 0 }), false);
    await replan('u1', NOW);
    expect(warn).toHaveBeenCalledWith({ userId: 'u1', failed: { attachFailed: 1 }, failures: [] }, expect.any(String));
  });

  it('names the blocks not kept over a refused one (createDeferred, updateDeferred) next to the failures', async () => {
    const { replan, warn } = setup(() => ({ updateFailed: 1, createDeferred: 1, updateDeferred: 2 }));
    expect(await replan('u1', NOW)).toEqual({ ...COUNTS, updateFailed: 1, createDeferred: 1, updateDeferred: 2 });
    expect(warn).toHaveBeenCalledWith({
      userId: 'u1', failed: { updateFailed: 1 }, deferred: { createDeferred: 1, updateDeferred: 2 }, failures: [],
    }, 'replan skipped blocks that failed to save (retried next cycle)');
  });

  it('caps a long error message', async () => {
    const { replan, warn } = setup((report) => {
      report({ kind: 'delete', blockId: 'b1', engineKey: null, error: new Error('x'.repeat(1000)) });
      return { deleteFailed: 1 };
    });
    await replan('u1', NOW);
    const logged = warn.mock.calls[0]![0] as { failures: Array<{ error: { message: string } }> };
    expect(logged.failures[0]!.error.message.length).toBeLessThanOrEqual(301);
  });

  it('logs a Prisma error by its last line (the informative one), whitespace collapsed', async () => {
    const prismaMessage = '\nInvalid `prisma.scheduledBlock.create()` invocation in\n/app/packages/db/dist/x.js:12:3\n\n  11 \n→ 12   return prisma.scheduledBlock.create(\nForeign key constraint violated:   `ScheduledBlock_taskId_fkey (index)`\n';
    const { replan, warn } = setup((report) => {
      report({ kind: 'create', blockId: null, engineKey: 'task:t1:0', error: Object.assign(new Error(prismaMessage), { code: 'P2003' }) });
      return { createFailed: 1 };
    });
    await replan('u1', NOW);
    const logged = warn.mock.calls[0]![0] as { failures: Array<{ error: { message: string } }> };
    expect(logged.failures[0]!.error.message).toBe('Foreign key constraint violated: `ScheduledBlock_taskId_fkey (index)`');
  });

  it('collapses the whitespace of a pretty-printed Google error body before capping it', async () => {
    const body = JSON.stringify({ error: { code: 403, message: 'Forbidden', errors: [{ reason: 'forbidden' }] } }, null, 2);
    const { replan, warn } = setup((report) => {
      report({ kind: 'update', blockId: 'b1', engineKey: null, error: Object.assign(new Error(`Google API error 403: ${body}`), { status: 403 }) });
      return { updateFailed: 1 };
    });
    await replan('u1', NOW);
    const logged = warn.mock.calls[0]![0] as { failures: Array<{ error: { message: string } }> };
    expect(logged.failures[0]!.error.message).toBe(
      'Google API error 403: { "error": { "code": 403, "message": "Forbidden", "errors": [ { "reason": "forbidden" } ] } }',
    );
  });

  it('a replan that THROWS after skipping rows still logs the reports gathered so far, then rethrows unchanged', async () => {
    const warn = vi.fn();
    const fatal = new TypeError('fetch failed');
    const forbidden = Object.assign(new Error('Google API error 403: forbidden'), { status: 403 });
    const replan = makeReplan({
      reconcile: async (_u, _n, report) => {
        report({ kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: forbidden });
        report({ kind: 'orphan', blockId: null, engineKey: 'task:t2:0', error: new Error('google 503') });
        throw fatal;
      },
      planLocally: async () => COUNTS,
      isConnected: async () => true,
      warn,
    });

    await expect(replan('u1', NOW)).rejects.toBe(fatal);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({
      userId: 'u1',
      failed: 'unavailable: the replan failed after skipping these rows',
      failures: [
        { kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: { name: 'Error', message: 'Google API error 403: forbidden', status: 403 } },
        { kind: 'orphan', blockId: null, engineKey: 'task:t2:0', error: { name: 'Error', message: 'google 503' } },
      ],
    }, 'replan skipped blocks that failed to save (retried next cycle)');
  });

  it('a replan that throws without having skipped anything logs nothing here', async () => {
    const warn = vi.fn();
    const replan = makeReplan({
      reconcile: async () => { throw new Error('boom'); }, planLocally: async () => COUNTS, isConnected: async () => true, warn,
    });
    await expect(replan('u1', NOW)).rejects.toThrow('boom');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an Error whose message is a number', Object.assign(new Error(), { message: 42 }), { name: 'Error', message: '42' }],
    ['an Error whose message is undefined', Object.assign(new Error(), { message: undefined }), { name: 'Error', message: 'undefined' }],
    ['an Error whose name is not a string', Object.assign(new Error('x'), { name: { odd: true } }), { name: '[object Object]', message: 'x' }],
    ['a thrown string', 'plain string', { message: 'plain string' }],
    ['a null-prototype object', Object.create(null) as unknown, { message: '[unprintable]' }],
    ['undefined', undefined, { message: 'undefined' }],
  ])('describes %s without throwing', async (_name, error, expected) => {
    const { replan, warn } = setup((report) => {
      report({ kind: 'update', blockId: 'b1', engineKey: null, error });
      return { updateFailed: 1 };
    });
    await replan('u1', NOW);
    const logged = warn.mock.calls[0]![0] as { failures: Array<{ error: unknown }> };
    expect(logged.failures[0]!.error).toEqual(expected);
  });

  it('a warn that throws never turns a successful replan into a failed one', async () => {
    const replan = makeReplan({
      reconcile: async (_u, _n, report) => {
        report({ kind: 'update', blockId: 'b1', engineKey: null, error: new Error('x') });
        return { ...COUNTS, updateFailed: 1 };
      },
      planLocally: async () => COUNTS,
      isConnected: async () => true,
      warn: () => { throw new Error('logger down'); },
    });
    await expect(replan('u1', NOW)).resolves.toMatchObject({ updateFailed: 1 });
  });

  it('stays silent on a clean run', async () => {
    const { replan, warn } = setup(() => ({ attachFailed: 0 }));
    await replan('u1', NOW);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('makeReplan while Google cannot be used (owner decision 2026-11-28)', () => {
  const DEFERRED = { ...COUNTS, googleDeferred: true as const, attachFailed: 3, pinnedFailed: 1 };
  async function setup(opts: { reconcileResult?: typeof COUNTS | typeof DEFERRED } = {}) {
    const { createGoogleReachability } = await import('../src/google-reachability.js');
    const reachability = createGoogleReachability();
    const reconcile = vi.fn(async () => opts.reconcileResult ?? COUNTS);
    const planDeferred = vi.fn(async () => DEFERRED);
    const planLocally = vi.fn(async () => COUNTS);
    const warn = vi.fn();
    const replan = makeReplan({ reconcile, planLocally, planDeferred, reachability, isConnected: async () => true, warn });
    return { reachability, reconcile, planDeferred, planLocally, warn, replan };
  }

  it('a deferred reconcile starts the back-off: the next replans plan without Google at once, until it ends', async () => {
    const s = await setup({ reconcileResult: DEFERRED });
    expect(await s.replan('u1', NOW)).toEqual(DEFERRED);
    expect(s.reachability.isBackedOff('u1', NOW + 1)).toBe(true);
    await s.replan('u1', NOW + 1000);
    expect(s.reconcile).toHaveBeenCalledTimes(1);
    expect(s.planDeferred).toHaveBeenCalledWith('u1', NOW + 1000, expect.any(Function));
    await s.replan('u1', NOW + 10 * 60_000); // past the back-off: Google is tried again
    expect(s.reconcile).toHaveBeenCalledTimes(2);
  });

  it('a reconcile that used Google clears the back-off', async () => {
    const s = await setup();
    s.reachability.markUnusable('u1', NOW - 10 * 60_000);
    await s.replan('u1', NOW);
    expect(s.reconcile).toHaveBeenCalledTimes(1);
    expect(s.reachability.unreachableSince('u1')).toBeNull();
  });

  it('a plan made without Google does not warn about the Google writes it skipped (one transition line instead) — a database refusal still warns', async () => {
    const s = await setup({ reconcileResult: DEFERRED });
    await s.replan('u1', NOW);
    await s.replan('u1', NOW + 1000);
    expect(s.warn).not.toHaveBeenCalled();
    // Review B: the warn now keys on the reported failure (the database refusal), not on the count alone.
    const t = await setup({ reconcileResult: { ...DEFERRED, createFailed: 1 } as never });
    t.reconcile.mockImplementationOnce((async (_u: string, _n: number, report: (f: unknown) => void) => {
      report({ kind: 'create', blockId: null, engineKey: 'task:t1:0', error: Object.assign(new Error('fk'), { code: 'P2003' }) });
      return { ...DEFERRED, createFailed: 1 };
    }) as never);
    await t.replan('u1', NOW);
    expect(t.warn).toHaveBeenCalledWith(expect.objectContaining({ failed: { createFailed: 1 } }), expect.any(String));
  });

  it('users without Google never touch the back-off', async () => {
    const { createGoogleReachability } = await import('../src/google-reachability.js');
    const reachability = createGoogleReachability();
    const planLocally = vi.fn(async () => COUNTS);
    const replan = makeReplan({ reconcile: vi.fn(), planLocally, planDeferred: vi.fn(), reachability, isConnected: async () => false });
    await replan('u1', NOW);
    expect(planLocally).toHaveBeenCalled();
    expect(reachability.unreachableSince('u1')).toBeNull();
  });
});

describe('makeReplan warns about real refusals even when the replan turned deferred partway (Review B, 2026-11-29)', () => {
  type Report = Parameters<NonNullable<Parameters<Parameters<typeof makeReplan>[0]['reconcile']>[2]>>[0];
  async function run(reports: Report[], counts: Record<string, number>) {
    const { GoogleApiError: ApiError } = await import('@notreclaim/google');
    void ApiError;
    const warn = vi.fn();
    const reconcile = async (_u: string, _n: number, report: (f: Report) => void) => {
      for (const r of reports) report(r);
      return { ...COUNTS, googleDeferred: true as const, ...counts };
    };
    const replan = makeReplan({ reconcile, planLocally: vi.fn(), isConnected: async () => true, warn });
    await replan('u1', NOW);
    return warn;
  }

  it('a 403 refusal before the outage began is still logged; the outage\'s own timeouts and circuit are not listed', async () => {
    const { GoogleApiError, GoogleTimeoutError } = await import('@notreclaim/google');
    const refusal = new GoogleApiError(403, 'forbidden', 'forbiddenForNonOrganizer', 'calendar');
    const warn = await run([
      { kind: 'update', blockId: 'b0', engineKey: 'task:t0:0', error: new GoogleTimeoutError(15_000) },
      { kind: 'circuit-open', blockId: null, engineKey: null, error: new GoogleTimeoutError(15_000) },
      { kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: refusal },
    ], { updateFailed: 3, attachFailed: 2 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0].failed).toEqual({ updateFailed: 3 }); // not the attaches the outage skipped
    expect(warn.mock.calls[0]![0].failures).toEqual([
      { kind: 'update', blockId: 'b1', engineKey: 'task:t1:0', error: expect.objectContaining({ status: 403 }) },
    ]);
  });

  it('only the outage\'s own failures: no warn (the reachability line says it)', async () => {
    const { GoogleTimeoutError } = await import('@notreclaim/google');
    const warn = await run([
      { kind: 'update', blockId: 'b0', engineKey: 'task:t0:0', error: new GoogleTimeoutError(15_000) },
      { kind: 'circuit-open', blockId: null, engineKey: null, error: new GoogleTimeoutError(15_000) },
    ], { updateFailed: 3, attachFailed: 2 });
    expect(warn).not.toHaveBeenCalled();
  });
});
