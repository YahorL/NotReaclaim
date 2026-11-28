import { describe, it, expect } from 'vitest';
import { labelToPriority, priorityLabel, type PriorityLabel } from '../../src/mcp/priority.js';

describe('priorityLabel', () => {
  it.each<[number, PriorityLabel]>([
    [0, 'critical'],
    [1, 'critical'],
    [2, 'high'],
    [3, 'medium'],
    [4, 'low'],
    [7, 'low'],
  ])('%i → %s', (priority, label) => {
    expect(priorityLabel(priority)).toBe(label);
  });
});

describe('labelToPriority', () => {
  it.each<[PriorityLabel, number]>([
    ['critical', 1],
    ['high', 2],
    ['medium', 3],
    ['low', 4],
  ])('%s → %i', (label, priority) => {
    expect(labelToPriority(label)).toBe(priority);
  });
});
