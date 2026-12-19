import { describe, it, expect } from 'vitest';
import { endedSlotRefusal, ENDED_SLOT_TEXT } from './endedSlot';

const NOW = Date.parse('2026-01-07T12:00:00.000Z');

describe('endedSlotRefusal', () => {
  it('manual tracking, the slot has ended → refused with the reason', () => {
    expect(endedSlotRefusal({ endsAtMs: NOW - 60_000, nowMs: NOW, requireStartToTrack: true })).toBe(ENDED_SLOT_TEXT);
  });

  it('manual tracking, the slot ends exactly now → refused (the server sweep takes endsAt <= now)', () => {
    expect(endedSlotRefusal({ endsAtMs: NOW, nowMs: NOW, requireStartToTrack: true })).toBe(ENDED_SLOT_TEXT);
  });

  it('manual tracking, a slot begun in the past that ends later → allowed (it has not ended)', () => {
    expect(endedSlotRefusal({ endsAtMs: NOW + 60_000, nowMs: NOW, requireStartToTrack: true })).toBeNull();
  });

  it('automatic tracking → allowed (a finished block is the time log there)', () => {
    expect(endedSlotRefusal({ endsAtMs: NOW - 60_000, nowMs: NOW, requireStartToTrack: false })).toBeNull();
  });

  it('settings not loaded (or failing) → allowed: the server refusal is the backstop', () => {
    expect(endedSlotRefusal({ endsAtMs: NOW - 60_000, nowMs: NOW, requireStartToTrack: undefined })).toBeNull();
  });
});
