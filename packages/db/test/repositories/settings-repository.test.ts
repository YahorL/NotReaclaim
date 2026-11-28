import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createSettingsRepository } from '../../src/repositories/settings-repository.js';
import { NotFoundError } from '../../src/errors.js';

const users = createUserRepository(prisma);
const repo = createSettingsRepository(prisma);

const settingsInput = () => ({
  timezone: 'America/New_York',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
  defaultMinChunkMs: 900000,
  defaultMaxChunkMs: 1800000,
});

describe('SettingsRepository', () => {
  it('creates settings on first upsert and returns null before that', async () => {
    const user = await users.create({ email: 's@example.com' });
    expect(await repo.getByUserId(user.id)).toBeNull();
    const created = await repo.upsert(user.id, settingsInput());
    expect(created).toMatchObject({ userId: user.id, timezone: 'America/New_York', horizonDays: 14 });
  });

  it('updates settings on a second upsert', async () => {
    const user = await users.create({ email: 's2@example.com' });
    await repo.upsert(user.id, settingsInput());
    const updated = await repo.upsert(user.id, { ...settingsInput(), timezone: 'Europe/Paris', horizonDays: 7 });
    expect(updated).toMatchObject({ timezone: 'Europe/Paris', horizonDays: 7 });
    const fetched = await repo.getByUserId(user.id);
    expect(fetched?.timezone).toBe('Europe/Paris');
  });

  it('requireStartSince: null by default; upsert and update set and clear it, and keep it when not sent', async () => {
    const user = await users.create({ email: 'since@example.com' });
    const created = await repo.upsert(user.id, settingsInput());
    expect(created.requireStartSince).toBeNull();
    const at = new Date('2026-01-05T09:30:00.123Z');
    expect((await repo.upsert(user.id, { ...settingsInput(), requireStartToTrack: true, requireStartSince: at })).requireStartSince).toEqual(at);
    expect((await repo.upsert(user.id, { ...settingsInput(), requireStartToTrack: true })).requireStartSince).toEqual(at);
    expect((await repo.update(user.id, { horizonDays: 7 })).requireStartSince).toEqual(at);
    expect((await repo.update(user.id, { requireStartToTrack: false, requireStartSince: null })).requireStartSince).toBeNull();
    expect((await repo.getByUserId(user.id))?.requireStartSince).toBeNull();
  });

  it('persists requireStartToTrack through upsert', async () => {
    const user = await users.create({ email: 'rst@example.com' });
    const created = await repo.upsert(user.id, { ...settingsInput(), requireStartToTrack: true });
    expect(created.requireStartToTrack).toBe(true);
    const updated = await repo.upsert(user.id, { ...settingsInput(), requireStartToTrack: false });
    expect(updated.requireStartToTrack).toBe(false);
  });

  it('round-trips buffer settings and defaults them to 0 when omitted', async () => {
    const user = await users.create({ email: 'buf@example.com' });
    const withBuffers = await repo.upsert(user.id, { ...settingsInput(), meetingBufferMs: 900000, taskBufferMs: 600000 });
    expect(withBuffers).toMatchObject({ meetingBufferMs: 900000, taskBufferMs: 600000 });
    const user2 = await users.create({ email: 'buf2@example.com' });
    const defaults = await repo.upsert(user2.id, settingsInput());
    expect(defaults).toMatchObject({ meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false });
  });

  it('defaults dayStartMinute to 0 and round-trips a 03:00 day start', async () => {
    const user = await users.create({ email: 'daystart@example.com' });
    const created = await repo.upsert(user.id, settingsInput());
    expect(created.dayStartMinute).toBe(0);
    const updated = await repo.upsert(user.id, { ...settingsInput(), dayStartMinute: 180 });
    expect(updated.dayStartMinute).toBe(180);
    expect((await repo.getByUserId(user.id))?.dayStartMinute).toBe(180);
  });

  it('defaults fillShortGaps to false and round-trips it through upsert and update', async () => {
    const user = await users.create({ email: 'gaps@example.com' });
    expect((await repo.upsert(user.id, settingsInput())).fillShortGaps).toBe(false);
    expect((await repo.upsert(user.id, { ...settingsInput(), fillShortGaps: true })).fillShortGaps).toBe(true);
    const patched = await repo.update(user.id, { fillShortGaps: false });
    expect(patched.fillShortGaps).toBe(false);
    expect(patched.horizonDays).toBe(14); // the column default, untouched by the update
    expect((await repo.update(user.id, { horizonDays: 9 })).fillShortGaps).toBe(false);
    await repo.update(user.id, { fillShortGaps: true });
    expect((await repo.getByUserId(user.id))?.fillShortGaps).toBe(true);
  });

  it('update writes only the given fields and leaves every other column as stored', async () => {
    const user = await users.create({ email: 'patch@example.com' });
    const created = await repo.upsert(user.id, { ...settingsInput(), horizonDays: 7, dayStartMinute: 180, requireStartToTrack: true });
    const updated = await repo.update(user.id, { meetingBufferMs: 900000, taskBufferMs: 600000 });
    expect(updated).toMatchObject({
      ...settingsInput(), horizonDays: 7, dayStartMinute: 180, requireStartToTrack: true,
      meetingBufferMs: 900000, taskBufferMs: 600000, id: created.id,
    });
    expect(await repo.getByUserId(user.id)).toEqual(updated);
  });

  it('update of a user without settings is a NotFoundError and creates nothing', async () => {
    const user = await users.create({ email: 'patch-none@example.com' });
    await expect(repo.update(user.id, { taskBufferMs: 60000 })).rejects.toBeInstanceOf(NotFoundError);
    expect(await repo.getByUserId(user.id)).toBeNull();
  });
});
