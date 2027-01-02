import type { WorkflowHost } from '@archon/core/workflows/host-store';
import {
  assertKnownRunAsUser,
  fireBinding,
  FireRefusedError,
} from '@archon/core/workflows/fire-binding';
import { drainResourceStartHost } from '@archon/core/workflows/resource-start-host';
import { nextClockTime } from '@archon/core/workflows/clock-times';
import { getTriggersPath, readWatchedBindings } from '@archon/core/workflows/trigger-files';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import { storedFault } from '@archon/core/workflows/host-drain-record';
import { startStateOf, type StartState } from '@archon/core/workflows/start-state';
import { queuedStartDrainOf } from '@archon/core/operations/queued-start-drain';
import { refusalRetryCommand } from '@archon/workflows/start-commands';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { observeStartExecutor } from '@archon/core/services/run-attention-watch';
import {
  awaitingExecution,
  type AwaitingExecution,
  type StartBindingInspection,
  type StartReceiptInspection,
} from '@archon/workflows/resource-start-store';
import { describeHolds } from '@archon/workflows/schemas/hold';
import {
  refusedBindingRetryable,
  type BindingRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import {
  fireStartOverrides,
  loadFireConfig,
  readFire,
  type FireFlagOptions,
} from './trigger-fire-flags';
import { unservedCommand } from '../routes/context';
import { writeJsonLine } from '../utils/stdout';
import { addTriggerFile, removeTriggerFile, setTriggerClock } from '../triggers/add-trigger-file';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { type FiringRun, registeredRuleFile } from '../triggers/registered-rule';
import { cliRunAsUser } from '../utils/cli-run-as';
import {
  type CallingNode,
  readCallingNode,
  readCallingPack,
  readCallingSimulation,
} from '../utils/calling-node';
import { type ClockFlags, clockSettingsOf } from './clock-flags';
import { executeStart } from './start';
import { checkTriggers } from './trigger-check';
import { recordByHand } from './pack-apply-standing';
import { scheduleTimer } from './trigger-schedule';
import { answerFire, awaitOthersPreparation, drainReceipt, receiptHolds } from './trigger-receipt';

import { wholeNumber } from '../utils/command-flags';
import { drainHosts } from '../utils/install-hosts';
import {
  followRetries,
  PREPARATION_WAIT,
  type PreparationWait,
} from '../utils/preparation-retries';
import { spawnAdmitted } from '../utils/spawn-admitted';
import type { PlainExit } from '../utils/exit-codes';
import { refused } from '../utils/print-refusal';
import { WrongUse } from '../utils/wrong-use';

/** `trigger fire`'s drain of one host: it throws, so the fire can tell its receipt's faults. */
export function drainHost(
  host: WorkflowHost,
  hostId: string,
  dispatch: TriggerDispatch
): Promise<void> {
  return drainResourceStartHost({
    ...host,
    hostId,
    startAdmitted: requestId => dispatch(requestId, hostId),
  });
}

type TriggerOptions = FireFlagOptions &
  ClockFlags & {
    host?: string;
    limit?: string;
    requireBindings?: boolean;
  };

/**
 * Hands an admitted request to its executor and names the process running it, or null when
 * the request already ran to its end in this call.
 */
export type TriggerDispatch = (
  requestId: string,
  hostId: string
) => Promise<StartedExecutor | null>;

/** The CLI's user, and the install's trigger host with where it came from and its adopted ids. */
async function triggerWhoami(host: WorkflowHost): Promise<void> {
  await writeJsonLine({
    ...(await cliRunAsUser(host.records.users)),
    triggerHost: await installTriggerHost(host.deps.store),
  });
}

/**
 * Each receipt, with `starts`: every start it recorded, by its id (null for one an older binary
 * recorded and nobody prepared), its binding and where it stands (`startStateOf`).
 * `awaitingExecution` are its starts that are admitted but whose run no
 * executor has claimed, each with what this process observes of its executor (`state`).
 * One reads `unowned` only when nothing can be running it: its hand-off recorded that it
 * started nothing, or the process it was handed to is gone from this host;
 * `archon start execute <startId> --host <hostId>` runs it once.
 * And `refusedBindings`: its bindings whose preparation failed or was refused, each with its
 * start's id, the failed boundary, the typed `refusal` its row recorded (null when none reads), for a
 * refusal of the pack's forge needs the reasons and remedies, `retry`, the command that
 * starts a refused one again when it recorded its start and no retry has taken it on yet
 * (`refusedBindingRetryable`), else null, and `retriedBy`, the receipt that retried it, else
 * null.
 * `holds` are the holds that keep the receipt's waiting starts (a binding not yet prepared,
 * or a queued request), each once; empty when none does. `runLimit` is the run limit while one of the
 * receipt's queued starts waits only for it (`RunLimitState.waiting`), else null. `itemsLimits` are
 * its queued starts that the items limit of their resource holds, each with that limit and number.
 * `damagedBindings` are its bindings that do not read, never prepared or run.
 */
async function triggerList(host: WorkflowHost, options: TriggerOptions): Promise<void> {
  const receipts = await host.deps.store.listStartReceipts(
    options.limit === undefined ? undefined : wholeNumber('--limit <n>', options.limit)
  );
  const held = await host.deps.store.listHeldStarts();
  const runLimit = await host.deps.store.getRunLimit();
  const itemsLimited = await host.deps.store.listItemsLimitedStarts();
  await writeJsonLine(
    await Promise.all(
      receipts.map(async receipt => {
        const inspection = await host.deps.store.getStartReceipt(receipt.id);
        const bindings = inspection?.bindings ?? [];
        return {
          ...receipt,
          starts: receiptStarts(inspection),
          damagedBindings: inspection?.damagedBindings ?? [],
          awaitingExecution: await receiptAwaitingExecution(host, bindings),
          refusedBindings: refusedBindingsOf(bindings),
          holds: receiptHolds(held, receipt.id, bindings),
          // The limit is read before the receipt, so a start a drain admitted in between is
          // still in `waiting`; only one that is still queued waits for it.
          runLimit: bindings.some(
            ({ requestStatus, disposition }) =>
              requestStatus === 'queued' && runLimit?.waiting.includes(disposition?.requestId ?? '')
          )
            ? runLimit && { limit: runLimit.limit, live: runLimit.live }
            : null,
          itemsLimits: itemsLimited.filter(({ requestId }) =>
            bindings.some(
              binding =>
                binding.requestStatus === 'queued' && binding.disposition?.requestId === requestId
            )
          ),
        };
      })
    )
  );
}

/** Every start of a receipt, whatever its state; a binding that matched nothing made none. */
function receiptStarts(
  receipt: StartReceiptInspection | null
): { startId: string | null; bindingId: string; status: StartState['status'] }[] {
  return [...(receipt?.bindings ?? []), ...(receipt?.damagedBindings ?? [])]
    .map(({ startId, bindingId }) => ({
      startId,
      bindingId,
      status: startStateOf(receipt, bindingId).status,
    }))
    .filter(({ status }) => status !== 'unmatched');
}

/**
 * A receipt's bindings whose preparation failed or was refused, for `trigger list`: `retry`
 * is the command that starts one again, offered as attention offers it
 * (`refusedBindingRetryable`), and `retriedBy` the receipt that already retried it, where the
 * start moved on.
 */
export function refusedBindingsOf(bindings: readonly StartBindingInspection[]): {
  startId: string | null;
  bindingId: string;
  status: StartBindingInspection['status'];
  error: string | null;
  forgeRefusal: StartBindingInspection['forgeRefusal'];
  refusal: BindingRefusal | null;
  retry: string | null;
  retriedBy: string | null;
}[] {
  return bindings
    .filter(binding => binding.status === 'rejected' || binding.status === 'failed')
    .map(binding => ({
      startId: binding.startId,
      bindingId: binding.bindingId,
      status: binding.status,
      error: binding.error,
      forgeRefusal: binding.forgeRefusal,
      refusal: binding.refusal ?? null,
      retry: refusedBindingRetryable(binding)
        ? refusalRetryCommand(binding, binding.refusal)
        : null,
      retriedBy: binding.retriedBy,
    }));
}

async function receiptAwaitingExecution(
  host: WorkflowHost,
  bindings: readonly StartBindingInspection[]
): Promise<AwaitingExecution[]> {
  const awaiting: AwaitingExecution[] = [];
  for (const binding of bindings) {
    if (binding.requestStatus !== 'admitted' || !binding.disposition) continue;
    const request = await host.deps.store.getResourceStartRequest(binding.disposition.requestId);
    const run = await host.deps.store.getWorkflowRun(binding.disposition.requestId);
    const waiting =
      run &&
      (await awaitingExecution(request, run, {
        observe: pending => observeStartExecutor(host.deps.store, pending),
      }));
    if (waiting) awaiting.push(waiting);
  }
  return awaiting;
}

/** The run and node a fire comes from, when it is made inside a workflow node; else null. */
async function firingNode(
  host: WorkflowHost,
  env: NodeJS.ProcessEnv
): Promise<(FiringRun & { node: CallingNode }) | null> {
  if (!env.WORKFLOW_ID) return null;
  const node = readCallingNode(env.WORKFLOW_ID, env);
  const run = await host.deps.store.getWorkflowRun(node.runId);
  if (!run)
    throw new Error(
      `The CLI opened a different store than the engine: it does not know WORKFLOW_ID ${node.runId}`
    );
  return { node, run, pack: readCallingPack(env.WORKFLOW_ID, env) };
}

/** Rethrows what stopped a fire, a refusal of `fireBinding`'s as the command's. */
function rethrowFireRefusal(error: unknown): never {
  if (!(error instanceof FireRefusedError) || error.code === 'priority_without_item') throw error;
  throw refused('trigger fire', { code: error.code, message: error.message });
}

async function triggerFire(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch,
  env: NodeJS.ProcessEnv,
  wait: PreparationWait,
  schedules: NativeScheduleOptions
): Promise<void> {
  const { target, layer, eventInputs } = await readFire(options);
  const firing = await firingNode(host, env);
  const file =
    target.kind === 'file'
      ? target.file
      : await registeredRuleFile(host, target, firing, schedules);
  const config = await loadFireConfig(file);
  const byTimer = target.kind === 'file' && target.asTimer && config.schedule !== undefined;
  const receipt = await fireBinding(host, {
    file,
    config,
    eventInputs,
    item: options.item,
    noItem: options.noItem,
    priority: options.priority,
    deliveryId: options.deliveryId,
    startOverrides: recorded => fireStartOverrides(options, layer, recorded),
    caller: firing ? { kind: 'run', ...firing.node } : byTimer ? { kind: 'timer' } : null,
  });
  const prepare = async (): Promise<void> => {
    await drainReceipt(host, receipt.receiptId, hostId => drainHost(host, hostId, dispatch));
    await awaitOthersPreparation(host, receipt.receiptId, wait);
  };
  await prepare();
  await followRetries(host.deps.store, [receipt.receiptId], prepare);
  await answerFire(host, receipt.receiptId);
}

/**
 * Drains one host and prints one JSON document: each run it started, each start it refused,
 * each start whose preparation failed and is tried again later, and the cause of its failure when
 * a later drain can still clear one. Any of the last three makes it exit 1: starting work is all
 * this command does, and that work did not start. No later drain prepares or names a refused
 * start, so it is reported here with what starts it again. One that is tried again is no failure
 * of the host (`drained` stays true), since attention lists every waiting start of a failed host.
 */
async function triggerDrain(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch
): Promise<PlainExit | void> {
  if (!options.host) throw new WrongUse();
  const { holds } = await host.deps.store.listHolds();
  // A start a hold keeps is not admitted; the drain starts the rest.
  if (holds.length > 0)
    process.stderr.write(
      `Holds are set (${describeHolds(holds)}); the drain starts only what no hold keeps. See archon hold list.\n`
    );
  const drained = await drainHosts(host, [options.host], dispatch);
  const { refusedStarts, retryingStarts, failures } = queuedStartDrainOf(drained);
  const unstarted = [...refusedStarts, ...retryingStarts];
  for (const { lines } of unstarted)
    process.stderr.write(`Draining host ${options.host}: ${lines.join('\n  ')}\n`);
  // One host fails at most once. Worded as the cause the drain records for attention.
  const [failure] = failures;
  const error = failure && storedFault(failure.error);
  if (error !== undefined)
    process.stderr.write(`The drain of host ${options.host} failed: ${error}\n`);
  await writeJsonLine({
    hostId: options.host,
    drained: error === undefined,
    holds,
    startedRuns: drained.startedRuns,
    refusedStarts,
    retryingStarts,
    ...(error === undefined ? {} : { error }),
  });
  if (error !== undefined || unstarted.length > 0) return 1;
}

async function scheduleTrigger(
  host: WorkflowHost,
  args: string[],
  options: TriggerOptions,
  schedules: NativeScheduleOptions
): Promise<void> {
  const operation = args[0];
  // An installed timer's job is written with `--config`, so schedule keeps that spelling; a
  // fire's own `--config` is a run config layer, which is where the two commands differ.
  const bindingFile = options.binding ?? options.config;
  if (!bindingFile || (operation !== 'install' && operation !== 'remove' && operation !== 'status'))
    throw new WrongUse();
  const config = await loadFireConfig(bindingFile);
  await scheduleTimer({
    operation,
    config,
    configPath: bindingFile,
    schedules,
    assertKnownRunAsUser: () => assertKnownRunAsUser(host, config),
  });
}

async function addTrigger(host: WorkflowHost, args: string[]): Promise<void> {
  const [file] = args;
  if (file === undefined) throw new WrongUse();
  const added = await addTriggerFile(host.deps.store, file);
  await recordByHand(file);
  await writeJsonLine({ added, ...(await addedRule(added)) });
}

/** When a file just added starts, if it is a clock or attention rule. */
async function addedRule(added: string): Promise<{
  clock?: { next: string; timeZone: string };
  attention?: { minIntervalSeconds: number };
}> {
  const { clock, attention } = await readWatchedBindings(getTriggersPath());
  const timed = clock.find(({ file }) => file === added);
  if (timed !== undefined) return { clock: nextClockTime(timed.clock, new Date()) };
  const watching = attention.find(({ file }) => file === added);
  return watching === undefined
    ? {}
    : { attention: { minIntervalSeconds: watching.attention.minIntervalSeconds } };
}

async function setTrigger(
  host: WorkflowHost,
  args: string[],
  { at, days, timeZone }: ClockFlags
): Promise<void> {
  const [id] = args;
  if (id === undefined) throw new WrongUse();
  if (at === undefined && days === undefined && timeZone === undefined)
    throw new WrongUse('Pass what to set: --at, --days or --time-zone.');
  const chosen = clockSettingsOf({ at, days, timeZone });
  await writeJsonLine(await setTriggerClock(host.deps.store, id, chosen));
}

async function removeTrigger(host: WorkflowHost, args: string[]): Promise<void> {
  const [id] = args;
  if (id === undefined) throw new WrongUse();
  await writeJsonLine({ removed: await removeTriggerFile(host.deps.store, id) });
}

export interface TriggerDependencies {
  /** Hands an admitted request to its executor; by default `start execute` in this process. */
  dispatch?: TriggerDispatch;
  /** The environment `fire` reads the calling node's identity from; by default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The scheduler `check`, `schedule` and a `fire` by name use; by default this host's. */
  schedules?: NativeScheduleOptions;
  /** How long `fire` waits for another process preparing its binding; by default a minute. */
  preparationWait?: PreparationWait;
}

/**
 * `archon trigger` from its route, on a workflow host of its own. `fire` and `drain` start work,
 * each admitted run in its own detached `start execute` process, so their host prepares the item
 * tracker first and this process makes its pass at exit. Every other action only reads, or edits
 * rules and timers, so its host leaves the tracker alone.
 *
 * A fire from code a dry run executes gets no host: the install's store is not its run's, and
 * nothing may start.
 */
export async function cliTriggerCommand(
  action: string | undefined,
  args: string[],
  options: TriggerOptions,
  context: { forgeTrustedEnv: NodeJS.ProcessEnv }
): Promise<PlainExit | void> {
  const simulation = action === 'fire' ? readCallingSimulation(process.env) : undefined;
  if (simulation !== undefined) {
    const { simulateFire } = await import('./trigger-fire-simulated');
    return simulateFire(simulation.storeRoot, options, process.env).catch(rethrowFireRefusal);
  }
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const startsWork = action === 'fire' || action === 'drain';
  const host = await createCliWorkflowHost({
    forgeTrustedEnv: context.forgeTrustedEnv,
    ...(startsWork ? {} : { preparesOnly: true as const }),
  });
  return triggerCommand(host, action, args, options, {
    dispatch: (requestId, hostId) => spawnAdmitted(host, requestId, hostId),
  });
}

/**
 * Runs one `archon trigger` action. `check` and `drain` return their exit status after printing
 * their report; every other action returns nothing and throws on failure.
 */
export async function triggerCommand(
  host: WorkflowHost,
  action: string | undefined,
  args: string[],
  options: TriggerOptions,
  dependencies: TriggerDependencies = {}
): Promise<PlainExit | void> {
  const dispatch: TriggerDispatch =
    dependencies.dispatch ??
    (async (requestId, hostId) => {
      // Runs in the foreground to its end, so nothing is left to record as starting.
      await executeStart(host, requestId, hostId);
      return null;
    });
  switch (action) {
    case 'whoami':
      return triggerWhoami(host);
    case 'list':
      return triggerList(host, options);
    case 'add':
      return addTrigger(host, args);
    case 'set':
      return setTrigger(host, args, options);
    case 'remove':
      return removeTrigger(host, args);
    case 'check':
      return checkTriggers(host, dependencies.schedules ?? {}, {
        requireBindings: options.requireBindings === true,
      });
    case 'fire':
      return triggerFire(
        host,
        options,
        dispatch,
        dependencies.env ?? process.env,
        dependencies.preparationWait ?? PREPARATION_WAIT,
        dependencies.schedules ?? {}
      ).catch(rethrowFireRefusal);
    case 'drain':
      return triggerDrain(host, options, dispatch);
    case 'schedule':
      return scheduleTrigger(host, args, options, dependencies.schedules ?? {});
    default:
      return unservedCommand({ positionals: ['trigger', action ?? ''] });
  }
}
