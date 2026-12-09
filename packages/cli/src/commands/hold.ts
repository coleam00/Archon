/**
 * `archon hold set|allow|lift|list`: hold new runs on the install, a project or an item (and
 * the items `part_of` it), allow a project or item through a broader hold, and lift either.
 * A start is kept by every hold on its chain that no allow on its chain excepts
 * (`keepingHolds`); running and paused runs go on. Lifting a hold drains each host this
 * install's trigger files name, as `trigger drain` would; a start another hold still keeps
 * stays, and the lift names that hold. A host named only by work in the store is another
 * machine's and is left to its own drain.
 */
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { resolveAttentionProject } from '@archon/core/operations/attention-queue';
import type { HeldStart, HoldLift } from '@archon/workflows/resource-start-store';
import {
  describeHold,
  describeHolds,
  describeHoldScope,
  type HoldAllow,
  type HoldTarget,
} from '@archon/workflows/schemas/hold';
import { HoldRefusedError } from '@archon/workflows/store';
import { writeJsonLine } from '../utils/stdout';
import { requireCliUserId } from '../utils/cli-user';
import { drainFailureReasons, drainInstallHosts } from '../utils/install-hosts';
import { resolveItemTarget } from './item-target';
import type { TriggerDispatch } from './trigger';

export const HOLD_USAGE =
  'Usage: archon hold <set|allow|lift|list> [--project <id|name|key>] [--item <key>] [--reason <text>] [--json]';

export interface HoldOptions {
  json: boolean;
  project?: string;
  item?: string;
  reason?: string;
  cwd: string;
}

/**
 * The scope the flags name: `--item` in `--project` or the working directory's project,
 * `--project` alone, or the install.
 */
async function holdTarget(host: WorkflowHost, options: HoldOptions): Promise<HoldTarget> {
  const project =
    options.project === undefined
      ? undefined
      : await resolveAttentionProject(host.records.codebases, options.project);
  if (project !== undefined && project.codebaseId === null)
    throw new Error(`No registered project matches '${options.project}'.`);
  if (options.item !== undefined) {
    const projectKey =
      project?.key ??
      (await resolveItemTarget(host, options.cwd, { item: options.item })).projectKey;
    return { scope: 'item', projectKey, key: options.item };
  }
  return project === undefined
    ? { scope: 'install' }
    : { scope: 'project', projectKey: project.key };
}

function targetText(target: HoldTarget): string {
  if (target.scope === 'install') return 'the install';
  return target.scope === 'project' ? `project ${target.projectKey}` : `item ${target.key}`;
}

function allowLine(allow: HoldAllow): string {
  const reason = allow.reason === null ? '' : `: ${allow.reason}`;
  return `${describeHoldScope(allow.target)} is allowed through ${describeHold(allow.excepts)}, by ${allow.setBy} at ${allow.setAt}${reason}`;
}

async function setHold(host: WorkflowHost, options: HoldOptions): Promise<number> {
  const target = await holdTarget(host, options);
  const { hold, alreadySet } = await host.deps.store.setHold({
    target,
    setBy: requireCliUserId(),
    reason: options.reason ?? null,
  });
  if (options.json) {
    await writeJsonLine({ hold, alreadySet });
    return 0;
  }
  console.log(
    alreadySet
      ? `New runs on ${targetText(target)} were already held: ${describeHold(hold)}.`
      : `New runs on ${targetText(target)} are held: ${describeHold(hold)}. Running runs continue. Lift with: archon hold lift${flags(target)}`
  );
  return 0;
}

async function allowHold(host: WorkflowHost, options: HoldOptions): Promise<number> {
  const target = await holdTarget(host, options);
  if (target.scope === 'install')
    throw new HoldRefusedError(
      'not_held',
      'Nothing is broader than the install, so it cannot be allowed through a hold. Name --project or --item.'
    );
  const { allows, alreadySet } = await host.deps.store.allowHold({
    target,
    setBy: requireCliUserId(),
    reason: options.reason ?? null,
  });
  if (options.json) {
    await writeJsonLine({ allows, alreadySet });
    return 0;
  }
  for (const allow of allows) console.log(allowLine(allow));
  if (alreadySet)
    console.log('Nothing changed: it was already allowed through every hold that keeps it.');
  // A start the allow opens is admitted by the next drain, as after a lift.
  return 0;
}

function flags(target: HoldTarget): string {
  if (target.scope === 'install') return '';
  return target.scope === 'project' ? ` --project ${target.projectKey}` : ` --item ${target.key}`;
}

/** A waiting start's key, to find it again after the lift's drain. */
function startKey(start: HeldStart): string {
  return start.kind === 'trigger' ? `${start.receiptId}/${start.bindingId}` : start.requestId;
}

/** What a lift opened and drained: `hold lift`'s answer, and the update's lift step. */
export interface LiftAndDrain {
  lift: HoldLift;
  drainedHosts: string[];
  /** One per host whose drain failed, and one per trigger file that did not read (no host). */
  failures: { hostId?: string; error: string }[];
  /** Hosts no trigger file here names whose work waits; each host's own drain starts it. */
  elsewhere: string[];
  /** Starts the lifted hold kept that another hold still keeps. */
  stillHeld: HeldStart[];
}

/**
 * Lift what `target` has set (`expected`: only the hold set at that time, see
 * `IResourceStartStore.liftHold`) and drain each host this install's trigger files name, so
 * the starts the hold kept start now.
 */
export async function liftHoldAndDrain(
  host: WorkflowHost,
  target: HoldTarget,
  dispatch: TriggerDispatch,
  expected?: { setAt: string }
): Promise<LiftAndDrain> {
  const { store } = host.deps;
  const before = await store.listHeldStarts();
  const lift = await store.liftHold(target, expected);
  // Lifting a hold opens what it kept; an allow lifted only holds more, so nothing to drain.
  const opened = lift.lifted === 'hold';
  // Drained after the lift, so a start held until the last moment is not left for a later pass.
  const drained = opened
    ? await drainInstallHosts(host, { dispatch })
    : { hostIds: [], failures: [] };
  const hostIds = drained.hostIds;
  const failures = drained.failures.map(failure => ({
    ...(failure.hostId === undefined ? {} : { hostId: failure.hostId }),
    error: drainFailureReasons([failure.error]),
  }));
  const after = opened ? await store.listHeldStarts() : [];
  const kept = new Set(
    lift.lifted === 'hold'
      ? before.filter(start => start.holds.some(hold => hold.id === lift.hold.id)).map(startKey)
      : []
  );
  // What the lifted hold kept and another hold still keeps.
  const stillHeld = after.filter(start => kept.has(startKey(start)) && start.holds.length > 0);
  // Read for the message only: a host named by no trigger file here is another machine's,
  // and its own drain starts what it holds.
  const elsewhere = [
    ...new Set(
      after.flatMap(start =>
        start.holds.length > 0 || start.hostId === null || hostIds.includes(start.hostId)
          ? []
          : [start.hostId]
      )
    ),
  ];
  return { lift, drainedHosts: hostIds, failures, elsewhere, stillHeld };
}

/** The operator's next step for a drain failure after a lift. */
export function drainFailureAdvice(failure: LiftAndDrain['failures'][number]): string {
  return failure.hostId === undefined
    ? `The hold is lifted, but a trigger file did not read: ${failure.error}. Fix it, then run archon trigger drain --host <host> for the host it names.`
    : `The hold is lifted, but draining host ${failure.hostId} failed: ${failure.error}. Retry with: archon trigger drain --host ${failure.hostId}`;
}

async function liftHold(
  host: WorkflowHost,
  options: HoldOptions,
  dispatch: TriggerDispatch
): Promise<number> {
  const target = await holdTarget(host, options);
  const result = await liftHoldAndDrain(host, target, dispatch);
  const { lift, drainedHosts, failures, elsewhere, stillHeld } = result;
  if (options.json) await writeJsonLine({ ...lift, drainedHosts, failures, elsewhere, stillHeld });
  else console.log(liftText(target, lift, drainedHosts, elsewhere, stillHeld));
  for (const failure of failures) process.stderr.write(`${drainFailureAdvice(failure)}\n`);
  return failures.length === 0 ? 0 : 1;
}

function liftText(
  target: HoldTarget,
  lift: HoldLift,
  hostIds: readonly string[],
  elsewhere: readonly string[],
  stillHeld: readonly HeldStart[]
): string {
  if (lift.lifted === null) return `Nothing is held or allowed on ${targetText(target)}.`;
  if (lift.lifted === 'allow')
    return `Removed the allow on ${targetText(target)}: ${describeHolds(lift.allows.map(allow => allow.excepts))} keeps its new starts again.`;
  const lines = [
    `Lifted ${describeHold(lift.hold)}. ${
      hostIds.length === 0
        ? 'No trigger file on this install names a host to drain.'
        : `Drained host(s) ${hostIds.join(', ')}.`
    }${
      elsewhere.length === 0
        ? ''
        : ` Work waits on host(s) ${elsewhere.join(', ')}, which no trigger file here names; each host's own drain starts it (archon trigger drain --host <host> where it runs).`
    } Waiting hand starts start on their own.`,
  ];
  if (lift.allows.length > 0)
    lines.push(
      `Its allows ended with it: ${lift.allows.map(allow => describeHoldScope(allow.target)).join(', ')}.`
    );
  for (const start of stillHeld)
    lines.push(
      `Still held: ${start.workflow ?? '(unreadable)'} ${
        start.kind === 'trigger' ? `receipt ${start.receiptId}` : `request ${start.requestId}`
      }, by ${describeHolds(start.holds)}.`
    );
  return lines.join('\n');
}

async function listHolds(host: WorkflowHost, json: boolean): Promise<number> {
  const holds = await host.deps.store.listHolds();
  if (json) {
    await writeJsonLine(holds);
    return 0;
  }
  if (holds.holds.length === 0) console.log('No hold is set.');
  for (const hold of holds.holds) console.log(`Held: ${describeHold(hold)}`);
  for (const allow of holds.allows) console.log(`Allowed: ${allowLine(allow)}`);
  return 0;
}

export async function holdCommand(
  host: WorkflowHost,
  action: string | undefined,
  options: HoldOptions,
  dispatch: TriggerDispatch
): Promise<number> {
  try {
    switch (action) {
      case 'set':
        return await setHold(host, options);
      case 'allow':
        return await allowHold(host, options);
      case 'lift':
        return await liftHold(host, options, dispatch);
      case 'list':
        return await listHolds(host, options.json);
      default:
        throw new Error(HOLD_USAGE);
    }
  } catch (error) {
    if (!(error instanceof HoldRefusedError)) throw error;
    // A refusal the operator acts on: a fixed code with --json, the message otherwise.
    if (options.json) await writeJsonLine({ ok: false, error: error.code, message: error.message });
    else console.error(`Error: ${error.message}`);
    return 1;
  }
}
