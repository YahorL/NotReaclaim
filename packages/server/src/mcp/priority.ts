/**
 * The priority words tools speak; the stored priority is a number (1 = most urgent). They are the
 * board's buckets (`≤1` critical, `2` high, `3` medium, `≥4` low), defined once in @notreclaim/db
 * (priority.ts) and named here as the tools use them.
 */
export {
  PRIORITY_BUCKETS as PRIORITY_LABELS,
  priorityBucket as priorityLabel,
  bucketPriority as labelToPriority,
  type PriorityBucket as PriorityLabel,
} from '@notreclaim/db';
