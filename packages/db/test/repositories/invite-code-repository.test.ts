import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createInviteCodeRepository } from '../../src/repositories/invite-code-repository.js';

const users = createUserRepository(prisma);
const repo = createInviteCodeRepository(prisma);

async function admin() {
  return users.create({ email: `admin-${Math.random()}@x.com`, isAdmin: true });
}

describe('InviteCodeRepository', () => {
  it('creates a code and finds it', async () => {
    const a = await admin();
    const inv = await repo.create({ code: 'ABC123', createdByUserId: a.id });
    expect(inv.maxUses).toBe(1);
    expect(inv.usedCount).toBe(0);
    expect(await repo.findByCode('ABC123')).toMatchObject({ id: inv.id });
    expect(await repo.findByCode('nope')).toBeNull();
  });

  it('tryConsume atomically consumes once and refuses thereafter (no double-spend)', async () => {
    const a = await admin();
    await repo.create({ code: 'ATOMIC', createdByUserId: a.id, maxUses: 1 });
    const now = new Date('2026-06-18T00:00:00Z');
    expect(await repo.tryConsume('ATOMIC', 'a@x.com', now)).toBe(true);
    expect(await repo.tryConsume('ATOMIC', 'a@x.com', now)).toBe(false); // exhausted
    expect((await repo.findByCode('ATOMIC'))?.usedCount).toBe(1); // not over-incremented
    expect(await repo.tryConsume('MISSING', 'a@x.com', now)).toBe(false);
    await repo.create({ code: 'EXP', createdByUserId: a.id, expiresAt: new Date('2000-01-01T00:00:00Z') });
    expect(await repo.tryConsume('EXP', 'a@x.com', now)).toBe(false);
    await repo.create({ code: 'BND', createdByUserId: a.id, email: 'only@x.com' });
    expect(await repo.tryConsume('BND', 'other@x.com', now)).toBe(false);
    expect(await repo.tryConsume('BND', 'only@x.com', now)).toBe(true);
  });

  describe('tryConsume with requireBoundEmail (password sign-up)', () => {
    const now = new Date('2026-12-22T00:00:00Z');
    const bound = { requireBoundEmail: true };

    it('refuses a code without an email and leaves it usable for a sign-up that takes one', async () => {
      const a = await admin();
      await repo.create({ code: 'UNBOUND', createdByUserId: a.id });
      expect(await repo.tryConsume('UNBOUND', 'a@x.com', now, bound)).toBe(false);
      expect((await repo.findByCode('UNBOUND'))?.usedCount).toBe(0);
      expect(await repo.tryConsume('UNBOUND', 'a@x.com', now)).toBe(true);
    });

    it('refuses a code for another address without consuming it, and takes the right one in any case', async () => {
      const a = await admin();
      await repo.create({ code: 'BOUND', createdByUserId: a.id, email: 'Only@X.com' });
      expect(await repo.tryConsume('BOUND', 'other@x.com', now, bound)).toBe(false);
      expect((await repo.findByCode('BOUND'))?.usedCount).toBe(0);
      expect(await repo.tryConsume('BOUND', 'only@x.com', now, bound)).toBe(true);
      expect(await repo.tryConsume('BOUND', 'only@x.com', now, bound)).toBe(false); // used up
    });

    it('refuses an expired code and an unknown one', async () => {
      const a = await admin();
      await repo.create({ code: 'OLD', createdByUserId: a.id, email: 'a@x.com', expiresAt: now });
      expect(await repo.tryConsume('OLD', 'a@x.com', now, bound)).toBe(false);
      expect((await repo.findByCode('OLD'))?.usedCount).toBe(0);
      expect(await repo.tryConsume('NONE', 'a@x.com', now, bound)).toBe(false);
    });

    it('lets one of several concurrent callers spend a single-use code', async () => {
      const a = await admin();
      await repo.create({ code: 'RACE', createdByUserId: a.id, email: 'a@x.com' });
      const results = await Promise.all(Array.from({ length: 5 }, () => repo.tryConsume('RACE', 'a@x.com', now, bound)));
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await repo.findByCode('RACE'))?.usedCount).toBe(1);
    });
  });
});
