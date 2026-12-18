import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { ConflictError, NotFoundError } from '../../src/errors.js';

const repo = createUserRepository(prisma);

describe('UserRepository', () => {
  it('creates and finds a user by id and email', async () => {
    const user = await repo.create({ email: 'a@example.com' });
    expect(user.id).toBeTypeOf('string');
    expect(await repo.findById(user.id)).toMatchObject({ email: 'a@example.com' });
    expect(await repo.findByEmail('a@example.com')).toMatchObject({ id: user.id });
  });

  it('returns null for a missing user', async () => {
    expect(await repo.findById('00000000-0000-0000-0000-000000000000')).toBeNull();
    expect(await repo.findByEmail('nobody@example.com')).toBeNull();
  });

  it('finds a user by googleId', async () => {
    const user = await repo.create({ email: 'g@example.com', googleId: 'google-123' });
    expect(await repo.findByGoogleId('google-123')).toMatchObject({ id: user.id });
  });

  it('throws ConflictError on duplicate email', async () => {
    await repo.create({ email: 'dup@example.com' });
    await expect(repo.create({ email: 'dup@example.com' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('updates a user and throws NotFoundError for a missing id', async () => {
    const user = await repo.create({ email: 'u@example.com' });
    const updated = await repo.update(user.id, { googleRefreshToken: 'tok' });
    expect(updated.googleRefreshToken).toBe('tok');
    await expect(
      repo.update('00000000-0000-0000-0000-000000000000', { googleRefreshToken: 'x' }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('throws ConflictError when updating email to an existing one', async () => {
    await repo.create({ email: 'taken@example.com' });
    const other = await repo.create({ email: 'other@example.com' });
    await expect(
      repo.update(other.id, { email: 'taken@example.com' }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it('throws ConflictError when updating googleId to one another user holds (the Google link race)', async () => {
    await repo.create({ email: 'holder@example.com', googleId: 'google-held' });
    const other = await repo.create({ email: 'linker@example.com' });
    await expect(
      repo.update(other.id, { googleId: 'google-held', googleRefreshToken: 'enc' }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await repo.findById(other.id))?.googleRefreshToken).toBeNull();
  });

  it('listConnectedIds returns only users with a googleRefreshToken', async () => {
    const connected = await repo.create({ email: 'conn@example.com' });
    await repo.update(connected.id, { googleRefreshToken: 'enc-token' });
    await repo.create({ email: 'unconnected@example.com' });

    const ids = await repo.listConnectedIds();

    expect(ids).toContain(connected.id);
    expect(ids).toHaveLength(1);
  });

  it('listConnectedIds leaves out a connection known to be broken (the poller waits for the user to reconnect)', async () => {
    const healthy = await repo.create({ email: 'healthy@example.com' });
    await repo.update(healthy.id, { googleRefreshToken: 'enc-1' });
    const broken = await repo.create({ email: 'revoked@example.com' });
    await repo.update(broken.id, { googleRefreshToken: 'enc-2', googleAuthBrokenAt: new Date('2026-11-28T10:00:00.000Z') });

    expect(await repo.listConnectedIds()).toEqual([healthy.id]);
  });

  it('records and clears googleAuthBrokenAt', async () => {
    const user = await repo.create({ email: 'broken@example.com' });
    expect(user.googleAuthBrokenAt).toBeNull();
    const brokenAt = new Date('2026-08-24T10:00:00.000Z');
    const broken = await repo.update(user.id, { googleAuthBrokenAt: brokenAt });
    expect(broken.googleAuthBrokenAt?.toISOString()).toBe(brokenAt.toISOString());
    const cleared = await repo.update(user.id, { googleAuthBrokenAt: null });
    expect(cleared.googleAuthBrokenAt).toBeNull();
  });

  it('setGoogleAuthBroken only writes when the flag actually flips', async () => {
    const user = await repo.create({ email: 'cas@example.com' });
    const brokenAt = new Date('2026-08-24T10:00:00.000Z');

    expect(await repo.setGoogleAuthBroken(user.id, null)).toBe(false); // already clear
    expect(await repo.setGoogleAuthBroken(user.id, brokenAt)).toBe(true);
    // A racing second failure loses and must not overwrite the FIRST failure's timestamp.
    expect(await repo.setGoogleAuthBroken(user.id, new Date('2026-08-24T11:00:00.000Z'))).toBe(false);
    expect((await repo.findById(user.id))?.googleAuthBrokenAt?.toISOString()).toBe(brokenAt.toISOString());

    expect(await repo.setGoogleAuthBroken(user.id, null)).toBe(true);
    expect((await repo.findById(user.id))?.googleAuthBrokenAt).toBeNull();
    expect(await repo.setGoogleAuthBroken(user.id, null)).toBe(false); // recovery announced once
  });

  it('setGoogleAuthBroken reports no write for a missing user', async () => {
    expect(await repo.setGoogleAuthBroken('missing-user-id', new Date())).toBe(false);
  });

  it('creates a user with a passwordHash and isAdmin', async () => {
    const user = await repo.create({ email: 'pw@example.com', passwordHash: 'argon$hash', isAdmin: true });
    const found = await repo.findById(user.id);
    expect(found?.passwordHash).toBe('argon$hash');
    expect(found?.isAdmin).toBe(true);
  });

  it('sets a passwordHash on an existing user via update', async () => {
    const user = await repo.create({ email: 'set@example.com' });
    expect(user.passwordHash).toBeNull();
    const updated = await repo.update(user.id, { passwordHash: 'new$hash' });
    expect(updated.passwordHash).toBe('new$hash');
  });

  it('cascade-deletes child rows when the user is deleted', async () => {
    const user = await repo.create({ email: 'cascade@example.com' });
    const task = await prisma.task.create({
      data: {
        userId: user.id,
        title: 'T',
        priority: 1,
        durationMs: 3600000,
        dueBy: new Date('2026-01-02T17:00:00.000Z'),
        minChunkMs: 900000,
        maxChunkMs: 1800000,
      },
    });
    await prisma.scheduledBlock.create({
      data: {
        userId: user.id,
        taskId: task.id,
        title: 'Focus',
        startsAt: new Date('2026-01-01T10:00:00.000Z'),
        endsAt: new Date('2026-01-01T10:30:00.000Z'),
      },
    });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await prisma.task.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.scheduledBlock.count({ where: { userId: user.id } })).toBe(0);
  });
});
