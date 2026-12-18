/**
 * The install's live usage limits, and whether one holds a start or has been released by a
 * switch of credential default. Admission holds a new binding start whose providers include
 * one with a live limit before it has a run or a checkout (`decideStart`), the reads that report
 * the hold name it from here too, and the due list wakes a paused run whose limit was released.
 *
 * Only what runs record is read: a run paused at a usage-limit wait (`pausedUsageLimitWait`)
 * whose reset is still ahead, and the provider and credential its waiting node's failure was
 * bound to (`limitFailure`). The wait stores neither, so an older binary that reads it strictly
 * still reads it. A wait whose failure names no provider holds nothing.
 *
 * A limit belongs to a credential, not to a provider: two credentials of one vendor can both be
 * limited, and a limit holds only the starts that would spend its credential now. When the
 * default its own run's project resolves to is another credential, the limit is released: the
 * run is due at once and spends the new default at its resume, and the limit holds nothing.
 * That is the operator's switch reaching paused work, not a fallback: nothing here ever
 * chooses a credential, it only compares what was spent with what the defaults now choose.
 */
import { limitFailure } from './node-record-reader';
import type { NodeCredential } from './schemas/node-execution';
import { readStartProviders, type PreparedWorkflowLaunch } from './schemas/prepared-launch';
import { pausedUsageLimitWait } from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';

/** A usage limit: the paused run that waits for it, the credential that ran out, its reset. */
export interface UsageLimit {
  provider: string;
  /**
   * The credential that ran out. Absent when its failure was recorded before nodes named their
   * credential, or its provider names no vendor: no switch can be shown to move off an unknown
   * credential, so such a limit holds every start of its provider until its reset, as before.
   */
  credential?: NodeCredential;
  runId: string;
  /** The waiting run's project, whose default decides whether a switch released the limit. */
  codebaseId: string | null;
  resumeAt: string;
}

/**
 * What the credential defaults choose for a project (null: the install) and vendor now, read
 * from one snapshot so admission decides synchronously. `refused`: a default names a credential
 * that no longer exists, or credentials are stored and none is chosen.
 */
export type CredentialChoice =
  | { kind: 'named'; name: string }
  | { kind: 'native' }
  | { kind: 'refused' };
export type CredentialChoiceReader = (
  codebaseId: string | null,
  vendor: string
) => CredentialChoice;

/** A store that holds no stored credentials: every provider uses its own login. */
export const NO_STORED_CREDENTIALS: CredentialChoiceReader = () => ({ kind: 'native' });

/** The install's live usage limits and the choices they are compared with. */
export interface UsageLimits {
  limits: readonly UsageLimit[];
  choices: CredentialChoiceReader;
}

/** The `node_failed` rows of the given runs, as `limitFailure` reads them. */
export type NodeFailureReader = (
  runIds: readonly string[]
) => Promise<
  ReadonlyMap<string, readonly { step_name: string | null; data: Record<string, unknown> }[]>
>;

/**
 * Whether a start or resume in `codebaseId`'s project would spend the credential `limit` ran
 * out on. A refused choice counts as spending it: a default that names a removed credential is
 * no switch, so the work keeps waiting rather than waking into a refusal.
 */
function spendsLimitedCredential(
  limit: Pick<UsageLimit, 'credential'>,
  choices: CredentialChoiceReader,
  codebaseId: string | null
): boolean {
  const { credential } = limit;
  if (credential === undefined) return true;
  const choice = choices(codebaseId, credential.vendor);
  switch (choice.kind) {
    case 'refused':
      return true;
    case 'native':
      return credential.source === 'native';
    case 'named':
      return credential.source === 'archon' && credential.name === choice.name;
  }
}

/** Whether a switch released `limit`: its own run's project now chooses another credential. */
export function usageLimitReleased(limit: UsageLimit, choices: CredentialChoiceReader): boolean {
  return !spendsLimitedCredential(limit, choices, limit.codebaseId);
}

/** `run`'s usage-limit wait while it still holds at `now`: its reset is later than now. */
function heldUsageLimitWait(run: Pick<WorkflowRun, 'status' | 'metadata'>, now: number) {
  const wait = pausedUsageLimitWait(run);
  return wait && Date.parse(wait.resumeAt) > now ? wait : undefined;
}

/**
 * The next reset after `now`, in epoch milliseconds, among `runs`' held usage-limit waits, or
 * undefined when none waits. It reads no failure and no credential choice, so it may name the
 * reset of a wait that holds no limit; waking then costs a reader one read that changes nothing.
 */
export function nextUsageLimitReset(
  runs: Iterable<Pick<WorkflowRun, 'status' | 'metadata'>>,
  now: number
): number | undefined {
  let next: number | undefined;
  for (const run of runs) {
    const wait = heldUsageLimitWait(run, now);
    const at = wait === undefined ? undefined : Date.parse(wait.resumeAt);
    if (at !== undefined && (next === undefined || at < next)) next = at;
  }
  return next;
}

/**
 * Every usage limit among `runs`: each run paused at a usage-limit wait whose `resumeAt` is
 * later than `now`, under the provider and credential its waiting node's latest failure names.
 * No write clears a limit: once its reset passes, or its run leaves the wait, the next read has
 * none, and the process's attention watcher wakes its waiters at the reset
 * (`nextUsageLimitReset`). `failures` is read only for the runs that wait.
 */
async function pausedUsageLimits(
  runs: Iterable<Pick<WorkflowRun, 'id' | 'status' | 'metadata' | 'codebase_id'>>,
  now: number,
  failures: NodeFailureReader
): Promise<UsageLimit[]> {
  const waits: { runId: string; codebaseId: string | null; nodeId: string; resumeAt: string }[] =
    [];
  for (const run of runs) {
    const wait = heldUsageLimitWait(run, now);
    if (wait)
      waits.push({
        runId: run.id,
        codebaseId: run.codebase_id ?? null,
        nodeId: wait.nodeId,
        resumeAt: wait.resumeAt,
      });
  }
  if (waits.length === 0) return [];
  const events = await failures(waits.map(wait => wait.runId));
  return waits.flatMap(({ runId, codebaseId, nodeId, resumeAt }) => {
    const failure = limitFailure(events, runId, nodeId);
    return failure === undefined ? [] : [{ ...failure, runId, codebaseId, resumeAt }];
  });
}

/** The live usage limits among `runs`: those no switch has released. */
export async function liveUsageLimits(
  runs: Iterable<Pick<WorkflowRun, 'id' | 'status' | 'metadata' | 'codebase_id'>>,
  now: number,
  failures: NodeFailureReader,
  choices: CredentialChoiceReader
): Promise<UsageLimits> {
  const limits = await pausedUsageLimits(runs, now, failures);
  return { limits: limits.filter(limit => !usageLimitReleased(limit, choices)), choices };
}

/** The ids of the runs among `runs` that wait for a limit a switch released. */
export async function releasedUsageLimitRuns(
  runs: Iterable<Pick<WorkflowRun, 'id' | 'status' | 'metadata' | 'codebase_id'>>,
  now: number,
  failures: NodeFailureReader,
  choices: CredentialChoiceReader
): Promise<ReadonlySet<string>> {
  const limits = await pausedUsageLimits(runs, now, failures);
  return new Set(
    limits.filter(limit => usageLimitReleased(limit, choices)).map(limit => limit.runId)
  );
}

/**
 * The usage limit that holds a start of `launch`: of the live limits on the providers it
 * records (`readStartProviders`), those whose credential the start's own project would spend
 * now, the one that resets last. A start is held while any of them is limited, since it could
 * not finish before that reset.
 */
export function usageLimitHolder(
  usageLimits: UsageLimits,
  launch: PreparedWorkflowLaunch
): UsageLimit | undefined {
  const providers = new Set(readStartProviders(launch));
  const codebaseId = launch.run.codebase_id ?? null;
  let holder: UsageLimit | undefined;
  for (const limit of usageLimits.limits) {
    if (
      providers.has(limit.provider) &&
      spendsLimitedCredential(limit, usageLimits.choices, codebaseId) &&
      (!holder || Date.parse(limit.resumeAt) > Date.parse(holder.resumeAt))
    )
      holder = limit;
  }
  return holder;
}
