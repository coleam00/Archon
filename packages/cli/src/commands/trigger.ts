import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
import { createLogger } from '@archon/paths';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assertKnownRunAsUser, fireBinding, fireConfig } from '@archon/core/workflows/fire-binding';
import {
  drainResourceStartHost,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import {
  deliverSettled,
  runConversationDestinations,
  runResultConversationId,
  type Delivered,
} from '@archon/core/workflows/run-settled-delivery';
import { clockTimes } from '@archon/core/workflows/clock-times';
import { getTriggersPath, readClockBindings } from '@archon/core/workflows/trigger-files';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import { storedFault } from '@archon/core/workflows/host-drain-record';
import { startOfRequest } from '@archon/core/workflows/start-state';
import { queuedStartDrainOf } from '@archon/core/operations/queued-start-drain';
import { checkoutHeldText } from '@archon/workflows/attention-text';
import { refusalRetryCommand } from '@archon/workflows/trigger-commands';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { observeStartExecutor } from '@archon/core/services/run-attention-watch';
import {
  awaitingExecution,
  type AwaitingExecution,
  type StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import { describeHolds } from '@archon/workflows/schemas/hold';
import type { TriggerConfig } from '@archon/workflows/schemas/resource-start';
import {
  refusedBindingRetryable,
  type BindingRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import {
  assertItemOptions,
  fireStartOverrides,
  fireTarget,
  readEventInputs,
  type FireFlagOptions,
} from './trigger-fire-flags';
import { CLIAdapter } from '../adapters/cli-adapter';
import { unservedCommand } from '../routes/context';
import { writeJsonLine, writeStderr } from '../utils/stdout';
import {
  claimDetachedRunProcessOwner,
  DETACHED_RUN_OWNER_ENV,
} from '../utils/detached-run-control';
import { registerOwnedRunTermination } from '../utils/owned-run-termination';
import { addTriggerFile, removeTriggerFile } from '../triggers/add-trigger-file';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { type FiringRun, registeredRuleFile } from '../triggers/registered-rule';
import { cliRunAsUser } from '../utils/cli-run-as';
import { type CallingNode, readCallingNode, readCallingPack } from '../utils/calling-node';
import { requestedBy } from '../utils/requested-by';
import { checkTriggers } from './trigger-check';
import { recordByHand } from './pack-apply-standing';
import { scheduleTimer } from './trigger-schedule';
import {
  awaitOthersPreparation,
  drainReceipt,
  PREPARATION_WAIT,
  type PreparationWait,
  receiptHolds,
  writeFiredReceipt,
} from './trigger-receipt';
import { spellRunCommand, CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';

import { drainHosts } from '../utils/install-hosts';
import { spawnAdmitted } from '../utils/spawn-admitted';
import type { PlainExit } from '../utils/exit-codes';

const log = createLogger('cli.trigger');
async function loadFireConfig(path: string): Promise<TriggerConfig> {
  return fireConfig(JSON.parse(await readFile(path, 'utf8')) as unknown);
}

/** `trigger fire`'s drain of one host: it throws, so the fire can tell its receipt's failures. */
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

type TriggerOptions = FireFlagOptions & {
  host?: string;
  owner?: string;
  yes?: boolean;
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
 * Each receipt, with `awaitingExecution`: its starts that are admitted but whose run no
 * executor has claimed, each with what this process observes of its executor (`state`).
 * One reads `unowned` only when nothing can be running it: its hand-off recorded that it
 * started nothing, or the process it was handed to is gone from this host;
 * `archon trigger execute <requestId> --host <hostId>` runs it once.
 * And `refusedBindings`: its bindings whose preparation failed or was refused, each with
 * the failed boundary, the typed `refusal` its row recorded (null when none reads), for a
 * refusal of the pack's forge needs the reasons and remedies, `retry`, the command that
 * starts a refused one again when it recorded its start and no retry has taken it on yet
 * (`refusedBindingRetryable`), else null, and `retriedBy`, the receipt that retried it, else
 * null.
 * `holds` are the holds that keep the receipt's waiting starts (a binding not yet prepared,
 * or a queued request), each once; empty when none does. `runLimit` is the run limit while one of the
 * receipt's queued starts waits only for it (`RunLimitState.waiting`), else null.
 * `damagedBindings` are its bindings that do not read, never prepared or run.
 */
async function triggerList(host: WorkflowHost, options: TriggerOptions): Promise<void> {
  const receipts = await host.deps.store.listStartReceipts(
    options.limit === undefined ? undefined : Number(options.limit)
  );
  const held = await host.deps.store.listHeldStarts();
  const runLimit = await host.deps.store.getRunLimit();
  await writeJsonLine(
    await Promise.all(
      receipts.map(async receipt => {
        const inspection = await host.deps.store.getStartReceipt(receipt.id);
        const bindings = inspection?.bindings ?? [];
        return {
          ...receipt,
          damagedBindings: inspection?.damagedBindings ?? [],
          awaitingExecution: await receiptAwaitingExecution(host, bindings),
          refusedBindings: refusedBindingsOf(receipt.id, bindings),
          holds: receiptHolds(held, receipt.id, bindings),
          // The limit is read before the receipt, so a start a drain admitted in between is
          // still in `waiting`; only one that is still queued waits for it.
          runLimit: bindings.some(
            ({ requestStatus, disposition }) =>
              requestStatus === 'queued' && runLimit?.waiting.includes(disposition?.requestId ?? '')
          )
            ? runLimit && { limit: runLimit.limit, live: runLimit.live }
            : null,
        };
      })
    )
  );
}

/**
 * A receipt's bindings whose preparation failed or was refused, for `trigger list`: `retry`
 * is the command that starts one again, offered as attention offers it
 * (`refusedBindingRetryable`), and `retriedBy` the receipt that already retried it, where the
 * start moved on.
 */
export function refusedBindingsOf(
  receiptId: string,
  bindings: readonly StartBindingInspection[]
): {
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
      bindingId: binding.bindingId,
      status: binding.status,
      error: binding.error,
      forgeRefusal: binding.forgeRefusal,
      refusal: binding.refusal ?? null,
      retry: refusedBindingRetryable(binding)
        ? refusalRetryCommand({ receipt: receiptId, binding: binding.bindingId }, binding.refusal)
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

async function triggerFire(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch,
  env: NodeJS.ProcessEnv,
  wait: PreparationWait,
  schedules: NativeScheduleOptions
): Promise<void> {
  const fired = fireTarget(options);
  if (fired === undefined)
    throw new Error(
      'Usage: archon trigger fire (--rule [<pack>/]<rule> [--project <project>] | --binding <file>) [--config <run-config.yaml>] [--model <tier|@alias>=<model>]'
    );
  const { target, layer } = fired;
  if (options.deliveryId !== undefined && options.deliveryId.length === 0)
    throw new Error('--delivery-id must not be empty.');
  const eventInputs = await readEventInputs(options);
  assertItemOptions(options);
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
  await drainReceipt(host, receipt.receiptId, hostId => drainHost(host, hostId, dispatch));
  await awaitOthersPreparation(host, receipt, wait);
  await writeFiredReceipt(host, receipt.receiptId);
}

/**
 * Drains one host and prints one JSON document: each run it started, each start it refused, and
 * the cause of its failure when a later drain can still clear one. Either of the last two makes
 * it exit 1. Starting work is all this command does, and no later drain prepares or names a
 * refused start, so it is reported here with what starts it again.
 */
async function triggerDrain(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch
): Promise<PlainExit | void> {
  if (!options.host) throw new Error('Usage: archon trigger drain --host <configured-host>');
  const { holds } = await host.deps.store.listHolds();
  // A start a hold keeps is not admitted; the drain starts the rest.
  if (holds.length > 0)
    process.stderr.write(
      `Holds are set (${describeHolds(holds)}); the drain starts only what no hold keeps. See archon hold list.\n`
    );
  const drained = await drainHosts(host, [options.host], dispatch);
  const { refusedStarts, failures } = queuedStartDrainOf(drained);
  for (const { lines } of refusedStarts)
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
    ...(error === undefined ? {} : { error }),
  });
  if (error !== undefined || refusedStarts.length > 0) return 1;
}

async function triggerExecute(
  host: WorkflowHost,
  args: string[],
  options: TriggerOptions
): Promise<void> {
  if (!args[0] || !options.host)
    throw new Error('Usage: archon trigger execute <admitted-request-id> --host <configured-host>');
  // Read the marker `spawnAdmitted` sets, then clear it before any node subprocess
  // can inherit it. Only a marked process that holds what `archon workflow cancel`
  // terminates (its own process group, or on Windows its job object) registers its PID.
  const detachedProcessOwner = process.env[DETACHED_RUN_OWNER_ENV] === '1';
  if (detachedProcessOwner) {
    Reflect.deleteProperty(process.env, DETACHED_RUN_OWNER_ENV);
    await claimDetachedRunProcessOwner();
  }
  const { deps } = host;
  let delivered: Delivered | undefined;
  const settled = startAdmittedResourceStart({
    requestId: args[0],
    hostId: options.host,
    host,
    // The CLI's own drain prints to the terminal and keeps the run's messages in the
    // conversation it names, whatever platform that conversation is on.
    createDelivery: async (run, fallbackConversationId) => {
      const resultOwnerId = runResultConversationId(run);
      let resultPlatformType: string | undefined;
      if (resultOwnerId) {
        try {
          const resultOwner = await host.records.conversations.getConversationById(resultOwnerId);
          resultPlatformType = resultOwner?.platform_type;
        } catch (error) {
          log.warn(
            { err: error as Error, runId: run.id, conversationId: resultOwnerId },
            'cli.trigger.conversation_lookup_failed'
          );
          console.warn(
            `Warning: could not look up conversation ${resultOwnerId}; ` +
              `continuing run ${run.id} without posting a terminal result card.`
          );
        }
      }
      const { executionConversationId, resultConversationId } = runConversationDestinations(
        run,
        resultPlatformType
      );
      const platform = new CLIAdapter({
        recordMessage: executionConversationId
          ? async (targetConversationId, message, metadata): Promise<void> => {
              await host.records.messages.addMessage(
                targetConversationId,
                'assistant',
                message,
                toPersistedMessageMetadata(metadata)
              );
            }
          : undefined,
      });
      if (resultConversationId) {
        delivered = {
          run,
          destination: { platform, resultConversationId },
        };
      }
      return { platform, conversationId: executionConversationId ?? fallbackConversationId, run };
    },
    guardOwnedRun: owned =>
      registerOwnedRunTermination({
        store: deps.store,
        ...owned,
        logModule: 'cli.trigger',
        detachedProcessOwner,
      }),
    ...(detachedProcessOwner ? { detachedProcessPid: process.pid } : {}),
  });
  const result = await deliverSettled(deps.store, settled, () => delivered);
  if (!result.success) throw new Error(`Run ${args[0]} did not complete: ${result.error}`);
}

async function inspectedRun(host: WorkflowHost, runId: string) {
  const run = await host.deps.store.getWorkflowRun(runId);
  return run
    ? {
        id: run.id,
        status: run.status,
        error: typeof run.metadata.error === 'string' ? run.metadata.error : null,
        inspectCommand: `archon workflow get ${run.id}`,
      }
    : null;
}

async function triggerInspect(host: WorkflowHost, args: string[]): Promise<void> {
  if (!args[0]) throw new Error('Usage: archon trigger inspect <receipt-or-request-id>');
  const value =
    (await host.deps.store.getStartReceipt(args[0])) ??
    (await host.deps.store.getResourceStartRequest(args[0]));
  if (!value) throw new Error('Trigger receipt or request not found.');
  if (!('launch' in value)) {
    await writeJsonLine({
      ...value,
      bindings: await Promise.all(
        value.bindings.map(async binding => ({
          ...binding,
          ...(binding.refusal?.checkoutHeld
            ? { refusedBecause: checkoutHeldText(binding.refusal.checkoutHeld) }
            : {}),
          run:
            binding.disposition?.status === 'admitted'
              ? await inspectedRun(host, binding.disposition.runId)
              : null,
        }))
      ),
    });
    return;
  }
  const requestedStart = await startOfRequest(host.deps.store.getStartReceipt, value);
  const ownRunId = requestedStart.start.status === 'admitted' ? requestedStart.start.runId : null;
  const ownRun = ownRunId ? await inspectedRun(host, ownRunId) : null;
  const blockingRunId = value.blocker?.kind === 'run' ? value.blocker.id : null;
  const abandonPrerequisite =
    'Verify the exact execution owner and its descendants have stopped. Age or an unreachable endpoint is not proof.';

  await writeJsonLine({
    ...value,
    // Where the start stands now, which the request's own `status` does not say once a drain
    // sent it back to preparation.
    ...requestedStart,
    requestedBy: await requestedBy(host, value.launch.run.metadata),
    usageLimit: await heldForUsageLimit(host, value),
    run: ownRunId
      ? {
          ...ownRun,
          id: ownRunId,
          status: ownRun?.status ?? null,
          inspectCommand: `archon workflow get ${ownRunId}`,
          recovery: {
            ...(value.status === 'admitted' && ownRun?.status === 'pending'
              ? {
                  retryPendingArgv: [
                    'archon',
                    'trigger',
                    'execute',
                    value.id,
                    '--host',
                    value.hostId,
                  ],
                  // A retry runs in the foreground, not as a detached owner, so
                  // `archon workflow cancel` can't reach it; its own signal handler can.
                  retryStop:
                    'The retry runs in the foreground. Stop it with Ctrl-C (SIGINT) in that terminal; it settles the run it owns.',
                }
              : {}),
            prerequisite: abandonPrerequisite,
            abandonCommand: spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', ownRunId),
          },
        }
      : null,
    blockingRun: blockingRunId
      ? {
          id: blockingRunId,
          status: value.blockerRunStatus,
          inspectCommand: `archon workflow get ${blockingRunId}`,
          recovery: {
            prerequisite: `This is the blocking run from another start, not this request. ${abandonPrerequisite}`,
            abandonCommand: spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', blockingRunId),
          },
        }
      : null,
  });
}

/** The usage limit holding a queued start in its next drain (`listUsageLimitedStarts`), or null. */
async function heldForUsageLimit(
  host: WorkflowHost,
  request: { id: string; status: string }
): Promise<{ provider: string; resetAt: string; runId: string } | null> {
  if (request.status !== 'queued') return null;
  const held = (await host.deps.store.listUsageLimitedStarts()).find(
    start => start.requestId === request.id
  );
  if (!held) return null;
  const { provider, resumeAt, runId } = held.usageLimit;
  return { provider, resetAt: resumeAt, runId };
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
    throw new Error(
      'Usage: archon trigger schedule <install|remove|status> --config <timer-binding.json>'
    );
  const config = await loadFireConfig(bindingFile);
  await scheduleTimer({
    operation,
    config,
    configPath: resolve(bindingFile),
    schedules,
    assertKnownRunAsUser: () => assertKnownRunAsUser(host, config),
  });
}

async function addTrigger(host: WorkflowHost, args: string[]): Promise<void> {
  const [file, ...rest] = args;
  if (file === undefined || rest.length > 0) throw new Error('Usage: archon trigger add <file>');
  const added = await addTriggerFile(host.deps.store, resolve(file));
  await recordByHand(resolve(file));
  await writeJsonLine({ added, ...(await addedClock(added)) });
}

/** When a file just added starts next, if it is a clock rule; one that does not read says why. */
async function addedClock(added: string): Promise<{ clock?: { next: string; timeZone: string } }> {
  const { bindings, unread } = await readClockBindings(getTriggersPath());
  for (const { file, reason, fix } of unread)
    if (file === added) await writeStderr(`${reason}. It starts nothing. Fix: ${fix}\n`);
  const rule = bindings.find(({ file }) => file === added);
  if (rule === undefined) return {};
  const { next } = clockTimes(rule.clock, new Date());
  return { clock: { next: next.scheduledFor, timeZone: rule.clock.timeZone } };
}

async function removeTrigger(host: WorkflowHost, args: string[]): Promise<void> {
  const [id, ...rest] = args;
  if (id === undefined || rest.length > 0)
    throw new Error('Usage: archon trigger remove <binding-id>');
  await writeJsonLine({ removed: await removeTriggerFile(host.deps.store, id) });
}

export interface TriggerDependencies {
  /** Hands an admitted request to its executor; by default `trigger execute` in this process. */
  dispatch?: TriggerDispatch;
  /** The environment `fire` reads the calling node's identity from; by default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The scheduler `check`, `schedule` and a `fire` by name use; by default this host's. */
  schedules?: NativeScheduleOptions;
  /** How long `fire` waits for another process preparing its binding; by default a minute. */
  preparationWait?: PreparationWait;
}

/**
 * `archon trigger` from its route, on a workflow host of its own that executes workflows. A
 * `trigger execute` process was handed its run by a drain of the host it runs for
 * (`executorHost`), so the run it ends admits that host's next start; each admitted run
 * starts in its own detached `trigger execute` process.
 */
export async function cliTriggerCommand(
  action: string | undefined,
  args: string[],
  options: TriggerOptions,
  context: { forgeTrustedEnv: NodeJS.ProcessEnv; executorHost: string | undefined }
): Promise<PlainExit | void> {
  const { createCliWorkflowHost } = await import('../utils/workflow-host');
  const host = await createCliWorkflowHost(
    { forgeTrustedEnv: context.forgeTrustedEnv },
    context.executorHost
  );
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
      await triggerCommand(host, 'execute', [requestId], { host: hostId });
      return null;
    });
  switch (action) {
    case 'whoami':
      return triggerWhoami(host);
    case 'list':
      return triggerList(host, options);
    case 'add':
      return addTrigger(host, args);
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
      );
    case 'drain':
      return triggerDrain(host, options, dispatch);
    case 'execute':
      return triggerExecute(host, args, options);
    case 'inspect':
      return triggerInspect(host, args);
    case 'schedule':
      return scheduleTrigger(host, args, options, dependencies.schedules ?? {});
    default:
      return unservedCommand({ positionals: ['trigger', action ?? ''] });
  }
}
