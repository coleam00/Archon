import { z } from 'zod';

export const attentionDegradedBaseSchema = z.object({
  type: z.literal('degraded'),
  reason: z.enum(['run_unreadable', 'end_unreadable']),
});

export const attentionDegradedSchema = attentionDegradedBaseSchema.extend({
  runId: z.string().optional(),
  endId: z.string().optional(),
});
export type AttentionDegraded = z.infer<typeof attentionDegradedSchema>;
export type IdentifiedAttentionDegraded = AttentionDegraded &
  ({ reason: 'run_unreadable'; runId: string } | { reason: 'end_unreadable'; endId: string });
export type AttentionRead<T> = T | IdentifiedAttentionDegraded;

export function isAttentionDegraded<T extends object>(
  entry: AttentionRead<T>
): entry is IdentifiedAttentionDegraded {
  return 'type' in entry && entry.type === 'degraded';
}

export function splitAttentionRead<T extends object>(
  entries: readonly AttentionRead<T>[]
): {
  values: T[];
  degraded: IdentifiedAttentionDegraded[];
} {
  const values: T[] = [];
  const degraded: IdentifiedAttentionDegraded[] = [];
  for (const entry of entries) {
    if (isAttentionDegraded(entry)) degraded.push(entry);
    else values.push(entry);
  }
  return { values, degraded };
}

/** The run ids of unreadable-run reports; an unreadable end reports an `endId`, not a run. */
export function unreadableRunIds(reports: readonly IdentifiedAttentionDegraded[]): Set<string> {
  return new Set(
    reports.flatMap(report => (report.reason === 'run_unreadable' ? [report.runId] : []))
  );
}

/** Membership is unknown for unreadable rows; project views must not expose their identities. */
export function scopeAttentionDegraded(
  reports: readonly AttentionDegraded[],
  scope: { kind: 'all' | 'project' }
): { degraded?: AttentionDegraded[] } {
  if (reports.length === 0) return {};
  return {
    degraded: reports.map(report =>
      scope.kind === 'all' ? report : { type: report.type, reason: report.reason }
    ),
  };
}
