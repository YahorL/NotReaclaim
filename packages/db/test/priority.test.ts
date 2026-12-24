import { describe, it, expect } from 'vitest';
import { PRIORITY_BUCKETS, bucketPriority, priorityBucket } from '../src/priority.js';

describe('priority buckets', () => {
  it.each([
    [-1, 'critical'],
    [0, 'critical'],
    [1, 'critical'],
    [2, 'high'],
    [3, 'medium'],
    [4, 'low'],
    [5, 'low'],
  ] as const)('priority %i is %s', (priority, bucket) => {
    expect(priorityBucket(priority)).toBe(bucket);
  });

  it('a move into a bucket writes a priority of that bucket, 1 to 4 in board order', () => {
    expect(PRIORITY_BUCKETS.map(bucketPriority)).toEqual([1, 2, 3, 4]);
    expect(PRIORITY_BUCKETS.map((b) => priorityBucket(bucketPriority(b)))).toEqual([...PRIORITY_BUCKETS]);
  });
});
