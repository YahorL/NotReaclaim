/** The priority words tools speak; the stored priority is a number (1 = most urgent). */
export type PriorityLabel = 'critical' | 'high' | 'medium' | 'low';

/** `≤1` critical, `2` high, `3` medium, `≥4` low — the web board's buckets. */
export function priorityLabel(p: number): PriorityLabel {
  if (p <= 1) return 'critical';
  if (p === 2) return 'high';
  if (p === 3) return 'medium';
  return 'low';
}

/** The number a label writes. */
export function labelToPriority(l: PriorityLabel): 1 | 2 | 3 | 4 {
  switch (l) {
    case 'critical': return 1;
    case 'high': return 2;
    case 'medium': return 3;
    case 'low': return 4;
  }
}
