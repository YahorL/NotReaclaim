/**
 * The Priorities board's priority buckets. A task's priority is stored as a number (1 = most
 * urgent) and shown as one of four buckets: ≤1 critical, 2 high, 3 medium, ≥4 low.
 *
 * The one source for the backend: the board column a write keeps free of sortOrder ties
 * (task-repository.ts) and the words the MCP tools speak (server mcp/priority.ts). The web keeps
 * its own copy in packages/web/src/app/priorities/priorityBucket.ts, as it imports no workspace
 * package: keep the two in step.
 */
export const PRIORITY_BUCKETS = ['critical', 'high', 'medium', 'low'] as const;
export type PriorityBucket = (typeof PRIORITY_BUCKETS)[number];

/** The bucket a stored priority falls in. */
export function priorityBucket(priority: number): PriorityBucket {
  if (priority <= 1) return 'critical';
  if (priority === 2) return 'high';
  if (priority === 3) return 'medium';
  return 'low';
}

/** The priority a move into `bucket` writes. */
export function bucketPriority(bucket: PriorityBucket): 1 | 2 | 3 | 4 {
  switch (bucket) {
    case 'critical': return 1;
    case 'high': return 2;
    case 'medium': return 3;
    case 'low': return 4;
  }
}
