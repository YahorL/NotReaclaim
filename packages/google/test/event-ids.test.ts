import { describe, it, expect } from 'vitest';
import { eventIdFor } from '../src/event-ids.js';

// Google: a client-chosen event id is base32hex (lowercase a-v, 0-9), 5 to 1024 characters.
const VALID = /^[0-9a-v]{5,1024}$/;

describe('eventIdFor', () => {
  it('derives a block id from the row uuid: nrb + its hex digits (lowercase, no dashes)', () => {
    expect(eventIdFor('block', '3F2504E0-4F89-11D3-9A0C-0305E82C3301')).toBe('nrb3f2504e04f8911d39a0c0305e82c3301');
  });

  it('derives an app-event id with its own prefix, so a block and an app event never share one', () => {
    const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
    expect(eventIdFor('appEvent', uuid)).toBe('nre3f2504e04f8911d39a0c0305e82c3301');
    expect(eventIdFor('appEvent', uuid)).not.toBe(eventIdFor('block', uuid));
  });

  it.each(['blk-1', 'b', 'Block_ID', 'ü', 'new-12'])('falls back to the hex of the UTF-8 bytes for a non-uuid id (%s)', (rowId) => {
    const id = eventIdFor('block', rowId);
    expect(id).toBe(`nrb${Buffer.from(rowId, 'utf8').toString('hex')}`);
    expect(id).toMatch(VALID);
  });

  it('every output is a valid Google event id and is stable for the same row', () => {
    for (const rowId of ['3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'abc', 'blk-1', '', 'new-12']) {
      expect(eventIdFor('block', rowId)).toMatch(VALID);
      expect(eventIdFor('block', rowId)).toBe(eventIdFor('block', rowId));
    }
  });
});
