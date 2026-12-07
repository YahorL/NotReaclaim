import { describe, it, expect } from 'vitest';
import { nextPauseEndMs, pausedToastText, pausedUntilLabel, pausedUntilMs } from './pause';

const NOW = Date.parse('2026-01-05T14:20:00.000Z'); // Mon 09:20 in New York

describe('pause after Stop (web helpers)', () => {
  it('pausedUntilMs: the end of a pause still ahead, else null', () => {
    expect(pausedUntilMs({ pausedUntil: '2026-01-05T14:45:00.000Z' }, NOW)).toBe(Date.parse('2026-01-05T14:45:00.000Z'));
    expect(pausedUntilMs({ pausedUntil: '2026-01-05T14:20:00.000Z' }, NOW)).toBeNull(); // ends now
    expect(pausedUntilMs({ pausedUntil: '2026-01-05T14:00:00.000Z' }, NOW)).toBeNull(); // over
    expect(pausedUntilMs({ pausedUntil: null }, NOW)).toBeNull();
    expect(pausedUntilMs({}, NOW)).toBeNull();
  });

  it('pausedUntilMs: only a task still in the plan (pending or scheduled) is paused', () => {
    const ahead = '2026-01-05T14:45:00.000Z';
    expect(pausedUntilMs({ pausedUntil: ahead, status: 'pending' }, NOW)).toBe(Date.parse(ahead));
    expect(pausedUntilMs({ pausedUntil: ahead, status: 'scheduled' }, NOW)).toBe(Date.parse(ahead));
    for (const status of ['completed', 'backlog', 'archived'] as const) {
      expect(pausedUntilMs({ pausedUntil: ahead, status }, NOW)).toBeNull();
    }
  });

  it('nextPauseEndMs: the soonest pause end still ahead among the tasks, or null', () => {
    expect(nextPauseEndMs([
      { pausedUntil: '2026-01-05T15:00:00.000Z', status: 'pending' },
      { pausedUntil: '2026-01-05T14:45:00.000Z', status: 'pending' },
      { pausedUntil: '2026-01-05T14:30:00.000Z', status: 'completed' },
      { pausedUntil: '2026-01-05T14:00:00.000Z', status: 'pending' },
      { pausedUntil: null, status: 'pending' },
    ], NOW)).toBe(Date.parse('2026-01-05T14:45:00.000Z'));
    expect(nextPauseEndMs([], NOW)).toBeNull();
  });

  it('pausedUntilLabel reads in the settings zone: the time alone today, the day otherwise', () => {
    expect(pausedUntilLabel(Date.parse('2026-01-05T14:45:00.000Z'), NOW, 'America/New_York')).toBe('Paused until 9:45 AM');
    expect(pausedUntilLabel(Date.parse('2026-01-05T14:45:00.000Z'), NOW, 'UTC')).toBe('Paused until 2:45 PM');
    const lateNow = Date.parse('2026-01-06T04:50:00.000Z'); // Mon 23:50 in New York
    expect(pausedUntilLabel(Date.parse('2026-01-06T05:20:00.000Z'), lateNow, 'America/New_York')).toBe('Paused until Tomorrow 12:20 AM');
  });

  it('pausedToastText names the task and the pause end the server set, in the settings zone', () => {
    expect(pausedToastText('Write report', Date.parse('2026-01-05T14:45:00.000Z'), NOW, 'America/New_York')).toBe('"Write report" paused until 9:45 AM');
  });
});
