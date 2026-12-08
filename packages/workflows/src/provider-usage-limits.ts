/**
 * The install's live usage limits by provider, and whether one holds a start. Admission holds a
 * new binding start whose providers include one with a live limit before it has a run or a
 * checkout (`decideStart`), and the reads that report the hold name it from here too.
 *
 * Only what runs record is read: a run paused at a usage-limit wait (`pausedUsageLimitWait`)
 * whose reset is still ahead, and the provider its waiting node's failure was bound to
 * (`limitFailureProvider`). The wait stores no provider, so an older binary that reads it
 * strictly still reads it. A wait whose failure names no provider holds nothing.
 */
import { limitFailureProvider } from './node-record-reader';
import { readStartProviders, type PreparedWorkflowLaunch } from './schemas/prepared-launch';
import { pausedUsageLimitWait } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';
import { splitAttentionRead } from './schemas/attention-degraded';
import type { IWorkflowStore } from './store';

/** A provider's live usage limit: the paused run that waits for it and when it resets. */
export interface UsageLimit {
  provider: string;
  runId: string;
  resumeAt: string;
}

/** The live usage limit of each limited provider, by provider id. */
export type ProviderUsageLimits = ReadonlyMap<string, UsageLimit>;

/** The `node_failed` rows of the given runs, as `limitFailureProvider` reads them. */
export type NodeFailureReader = (
  runIds: readonly string[]
) => Promise<
  ReadonlyMap<string, readonly { step_name: string | null; data: Record<string, unknown> }[]>
>;

/**
 * The live usage limits among `runs`: each run paused at a usage-limit wait whose `resumeAt` is
 * later than `now`, under the provider its waiting node's latest failure names. When several
 * runs wait for one provider, the latest reset is the limit, since that is when it passes. No
 * timer clears a limit: once its reset passes, or its run leaves the wait, the next read has
 * none. `failures` is read only for the runs that wait.
 */
export async function liveUsageLimits(
  runs: Iterable<Pick<WorkflowRun, 'id' | 'status' | 'metadata'>>,
  now: number,
  failures: NodeFailureReader
): Promise<ProviderUsageLimits> {
  const waits: { runId: string; nodeId: string; resumeAt: string }[] = [];
  for (const run of runs) {
    const wait = pausedUsageLimitWait(run);
    if (wait && Date.parse(wait.resumeAt) > now)
      waits.push({ runId: run.id, nodeId: wait.nodeId, resumeAt: wait.resumeAt });
  }
  const limits = new Map<string, UsageLimit>();
  if (waits.length === 0) return limits;
  const events = await failures(waits.map(wait => wait.runId));
  for (const { runId, nodeId, resumeAt } of waits) {
    const provider = limitFailureProvider(events, runId, nodeId);
    if (provider === undefined) continue;
    const known = limits.get(provider);
    if (!known || Date.parse(resumeAt) > Date.parse(known.resumeAt))
      limits.set(provider, { provider, runId, resumeAt });
  }
  return limits;
}

/** The install's live usage limits read through the store's run and event reads. */
export async function readUsageLimits(
  store: Pick<IWorkflowStore, 'listUnfinishedRuns' | 'listEventsForRuns'>,
  now = Date.now()
): Promise<ProviderUsageLimits> {
  // A row that does not read records no wait this read could trust.
  const runs = splitAttentionRead(await store.listUnfinishedRuns()).values;
  return liveUsageLimits(runs, now, ids => store.listEventsForRuns(ids, ['node_failed']));
}

/**
 * The usage limit that holds a start of `launch`: of the providers it records
 * (`readStartProviders`), the limited one that resets last. A start is held while any of its
 * providers is limited, since it could not finish before that reset.
 */
export function usageLimitHolder(
  limits: ProviderUsageLimits,
  launch: PreparedWorkflowLaunch
): UsageLimit | undefined {
  let holder: UsageLimit | undefined;
  for (const provider of readStartProviders(launch)) {
    const limit = limits.get(provider);
    if (limit && (!holder || Date.parse(limit.resumeAt) > Date.parse(holder.resumeAt)))
      holder = limit;
  }
  return holder;
}
