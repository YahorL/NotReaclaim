import { describe, it, expect } from 'vitest';
import { createCalendarEventSchema, rangeQuerySchema } from '../src/schemas.js';

// What zod 3's z.string().datetime() accepted, which the API keeps accepting on zod 4.
describe('datetime fields', () => {
  const ok = (s: string) => rangeQuerySchema.safeParse({ from: s }).success;

  it('take a UTC time with or without seconds and with any fraction', () => {
    for (const s of ['2026-01-09T17:00Z', '2026-01-09T17:00:00Z', '2026-01-09T17:00:00.000Z', '2026-01-09T17:00:00.123456789Z', '2024-02-29T23:59Z']) {
      expect(ok(s), s).toBe(true);
    }
  });

  it('refuse an offset, a missing or lowercase Z, an impossible date or time, and a bare hour', () => {
    for (const s of ['2026-01-09T17:00:00+02:00', '2026-01-09T17:00:00', '2026-01-09T17:00:00z', '2026-02-29T10:00Z', '2026-01-09T24:00Z', '2026-01-09T17Z', '2026-01-09 17:00Z', '2026-01-09T17:00:60Z', '2026-01-09T17:00:00.Z']) {
      expect(ok(s), s).toBe(false);
    }
  });

  it('report a bad one with zod 4\'s datetime wording, and still run the range check on the body', () => {
    const r = createCalendarEventSchema.safeParse({ title: 'E', startsAt: '', endsAt: '2026-01-09T17:00Z' });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => [i.path.join('.'), i.message])).toEqual([
      ['startsAt', 'Invalid ISO datetime'],
      ['', 'startsAt must be before endsAt'],
    ]);
  });
});
