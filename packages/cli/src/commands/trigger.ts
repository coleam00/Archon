import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { toPersistedMessageMetadata } from '@archon/core/types';
import { createLogger } from '@archon/paths';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  drainResourceStartHost,
  findOrRegisterCodebase,
  startAdmittedResourceStart,
} from '@archon/core/workflows/resource-start-host';
import {
  deliverSettled,
  runConversationDestinations,
  type Delivered,
} from '@archon/core/workflows/run-settled-delivery';
import { firedSource } from '@archon/core/workflows/trigger-files';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import { hostDrainCause } from '@archon/core/workflows/host-drain-record';
import { checkoutHeldText } from '@archon/workflows/attention-text';
import { refusalRetryCommand } from '@archon/workflows/trigger-commands';
import type { StartedExecutor } from '@archon/core/workflows/start-executor';
import { getTriggersPath, triggerRevision } from '@archon/core/workflows/run-ended';
import { registeredProjectKeyForPath } from '@archon/core/services/codebase-checkout-resolver';
import { observeStartExecutor } from '@archon/core/services/run-attention-watch';
import { readRunItemId } from '@archon/workflows/item-of-run';
import {
  awaitingExecution,
  SourceReceiptDigestConflictError,
  type AwaitingExecution,
  type StartBindingInspection,
} from '@archon/workflows/resource-start-store';
import { describeHolds } from '@archon/workflows/schemas/hold';
import {
  mappedItemKey,
  RUN_SOURCE_ACTOR,
  requestingRun,
  type SourceReceiptInput,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import {
  refusedBindingRetryable,
  type BindingRefusal,
} from '@archon/workflows/schemas/binding-refusal';
import {
  assertItemOptions,
  fireBindingFile,
  fireStartOverrides,
  readEventInputs,
  type FireFlagOptions,
} from './trigger-fire-flags';
import { CLIAdapter } from '../adapters/cli-adapter';
import { writeJsonLine } from '../utils/stdout';
import {
  claimDetachedRunProcessOwner,
  DETACHED_RUN_OWNER_ENV,
} from '../utils/detached-run-control';
import { registerOwnedRunTermination } from '../utils/owned-run-termination';
import { addTriggerFile, removeTriggerFile } from '../triggers/add-trigger-file';
import type { NativeScheduleOptions } from '../triggers/native-schedule';
import { fireConfig } from '../triggers/fire-binding-check';
import { cliRunAsUser } from '../utils/cli-run-as';
import { readCallingNode } from '../utils/calling-node';
import { requestedBy } from '../utils/requested-by';
import { checkTriggers } from './trigger-check';
import { assertKnownRunAsUser, scheduleTimer } from './trigger-schedule';
import {
  awaitOthersPreparation,
  drainReceipt,
  PREPARATION_WAIT,
  type PreparationWait,
  receiptHolds,
  writeFiredReceipt,
} from './trigger-receipt';
import { spellRunCommand, CLI_WORKFLOW_SURFACE } from '@archon/workflows/deps';

import { spawnAdmitted } from '../utils/spawn-admitted';

/** The input names a binding maps, for a message that tells the operator what to pass. */
function mappedNames(inputs: Readonly<Record<string, unknown>> | undefined): string {
  const names = Object.keys(inputs ?? {});
  return names.length === 0 ? 'it maps none' : names.join(', ');
}

async function loadFireConfig(path: string): Promise<TriggerConfig> {
  return fireConfig(JSON.parse(await readFile(path, 'utf8')) as unknown);
}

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
        const bindings = (await host.deps.store.getStartReceipt(receipt.id))?.bindings ?? [];
        return {
          ...receipt,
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

/**
 * A fire from inside a workflow node records that run and node as the receipt's source
 * actor, so the started run and an operator can follow the chain. Outside a run: none.
 */
async function requestingSourceActor(
  host: WorkflowHost,
  env: NodeJS.ProcessEnv
): Promise<SourceReceiptInput['sourceActor']> {
  if (!env.WORKFLOW_ID) return null;
  const caller = readCallingNode(env.WORKFLOW_ID, env);
  if (!(await host.deps.store.getWorkflowRun(caller.runId)))
    throw new Error(
      `The CLI opened a different store than the engine: it does not know WORKFLOW_ID ${caller.runId}`
    );
  return { source: RUN_SOURCE_ACTOR, id: caller.runId, display: caller.nodePath };
}

/**
 * A fire from inside a run stays on that run's item; the root run of a sub-run holds it.
 * The item crosses the fire as its key and is resolved again in the new start's project,
 * so it is the caller's item only when that project is the item's. A start in another
 * project is refused here, where the fire still knows the item was not named: joining the
 * same key there would be a different item, and starting with none would drop the run
 * from the item's history.
 */
async function inheritedItemKey(
  host: WorkflowHost,
  sourceActor: SourceReceiptInput['sourceActor'],
  cwd: string
): Promise<string | undefined> {
  const caller = requestingRun(sourceActor);
  if (!caller) return undefined;
  const itemId = await readRunItemId(host.deps.store, caller.runId);
  const item = itemId === null ? null : await host.deps.store.getItem(itemId);
  if (!item) return undefined;
  const project = await registeredProjectKeyForPath(cwd, host.records.codebases);
  if (project === null)
    throw new Error(
      `This run is on item '${item.key}' in project '${item.projectKey}', but the fired start's checkout (${cwd}) is not a registered project, so it cannot be that item's project. The start cannot inherit the item: pass --item <key> to name its item there, or --no-item to start it on no item.`
    );
  if (project !== item.projectKey)
    throw new Error(
      `This run is on item '${item.key}' in project '${item.projectKey}', but the fired start runs in project '${project}'. An item belongs to one project, so the start cannot inherit it: pass --item <key> to name its item there, or --no-item to start it on no item.`
    );
  return item.key;
}

/**
 * Whether the fire asks its acceptance to give the item priority. The acceptance that records
 * the delivery writes it, so the item must be known and its checkout's project registered
 * first, as preparation would register it. A recorded delivery replays and gives nothing.
 */
async function firePriority(
  host: WorkflowHost,
  options: TriggerOptions,
  recorded: boolean,
  itemKey: string | undefined,
  cwd: string
): Promise<boolean> {
  if (options.priority !== true || recorded) return false;
  if (itemKey === undefined)
    throw new Error(
      '--priority needs an item: pass --item <key>. Nothing was recorded or started.'
    );
  await findOrRegisterCodebase(host, cwd);
  return true;
}

/**
 * The item a fire's start is on: `--item` first, none with `--no-item`, then the
 * binding's `item` mapping read from the event inputs (`--inputs` and `--input`), then
 * the calling run's item, read through `inherited` only when nothing before it decides. A binding that maps its item never
 * inherits one, and a fire whose inputs cannot name the item is refused before anything
 * is recorded. A recorded delivery keeps its first acceptance's item, so only `--item` and
 * `--no-item` are read for it.
 */
export async function fireItemKey(fire: {
  config: TriggerConfig;
  explicit: string | undefined;
  noItem: boolean;
  eventInputs: Readonly<Record<string, unknown>> | undefined;
  recorded: boolean;
  inherited: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const { config } = fire;
  if (fire.noItem) return undefined;
  if (fire.explicit !== undefined || fire.recorded) return fire.explicit;
  if (config.item === undefined) return fire.inherited();
  const inputs = fire.eventInputs ?? {};
  const mapped = mappedItemKey(
    config.item,
    Object.hasOwn(inputs, config.item.field) ? inputs[config.item.field] : undefined
  );
  if (!mapped.ok)
    throw new Error(
      `Binding '${config.binding.bindingId}' names its item from the fire's --inputs or --input, but its ${mapped.reason}. Nothing was recorded or started.`
    );
  return mapped.key;
}

async function triggerFire(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch,
  env: NodeJS.ProcessEnv,
  wait: PreparationWait
): Promise<void> {
  const bindingFile = fireBindingFile(options);
  if (bindingFile === undefined)
    throw new Error(
      'Usage: archon trigger fire --binding <timer-binding.json> [--config <run-config.yaml>] [--model <tier|@alias>=<model>]'
    );
  if (options.deliveryId !== undefined && options.deliveryId.length === 0)
    throw new Error('--delivery-id must not be empty.');
  const eventInputs = await readEventInputs(options);
  assertItemOptions(options);
  const config = await loadFireConfig(bindingFile);
  // A fire has no ended or asking run to take the checkout from; starting the stage anyway would
  // cut it from the base branch, which is the one place this binding must never run.
  if (config.on?.runEnded?.checkout !== undefined)
    throw new Error(
      `${bindingFile} takes its checkout from the run that ended (on.runEnded.checkout), so a fire has none to give it. To start '${config.binding.launch.workflowName}' on a run's checkout by hand, run archon workflow run --workflow ${config.binding.launch.workflowName} --project <project> --adopt <run-id> --item <key>, naming the run that holds the branch: after a read-only check, the run in the check's metadata.checkout_handoff.runId (archon workflow get <check-run-id> --json), not the check.`
    );
  if (config.on?.asksSettled?.checkout !== undefined)
    throw new Error(
      `${bindingFile} takes its checkout from the run that left the asks (on.asksSettled.checkout), so a fire has none to give it. To start '${config.binding.launch.workflowName}' on that checkout by hand, run archon workflow run --workflow ${config.binding.launch.workflowName} --project <project> --adopt <holder-run-id> --item <key>, naming the run that holds the checkout: metadata.asks_checkout.handoff.runId in archon workflow get <asking-run-id> --json, which after a read-only asking stage is the run it was given, not the asking run. When asks_checkout records a refusal, or none, no checkout is left: run the asking workflow again on the item. Pass an --input <name>=<value> for each input the file maps (${mappedNames(config.on.asksSettled.inputs)}): --adopt carries the checkout, not the answers. Read the answers from archon workflow runs --item <key> --json (its answers of kind 'ask': the asking run's for an input read from { answers: true }; for { item: answers }, all of them and its rulings whose withdrawn is null) and the asking run's inputs from archon workflow get <asking-run-id> --json.`
    );
  const sourceActor = await requestingSourceActor(host, env);
  // A redelivery keeps the binding snapshot of its first acceptance, so today's users
  // must not turn a recorded delivery into a failure; the store answers replay or
  // conflict for it. This lookup is the only run-as gate before persistence. It holds
  // because receipts are never deleted: retention would let a vanished receipt pass
  // here as an unvalidated first acceptance.
  const recorded =
    options.deliveryId !== undefined &&
    (await host.deps.store.hasStartReceiptForDelivery(config.sourceInstanceId, options.deliveryId));
  if (!recorded) await assertKnownRunAsUser(host, config);
  const startOverrides = await fireStartOverrides(options, recorded);
  const itemKey = await fireItemKey({
    config,
    explicit: options.item,
    noItem: options.noItem === true,
    eventInputs,
    recorded,
    inherited: () => inheritedItemKey(host, sourceActor, config.binding.launch.cwd),
  });
  const priority = await firePriority(host, options, recorded, itemKey, config.binding.launch.cwd);
  const binding = {
    ...config.binding,
    ...(eventInputs !== undefined ? { eventInputs } : {}),
    ...(startOverrides === undefined ? {} : { startOverrides }),
    bindingRevision: triggerRevision(config),
  };
  const receipt = await host.deps.store
    .acceptStartReceipt({
      receipt: {
        id: randomUUID(),
        sourceInstanceId: config.sourceInstanceId,
        deliveryId: options.deliveryId ?? null,
        contentDigest: createHash('sha256')
          .update(JSON.stringify(options.deliveryId === undefined ? config : (eventInputs ?? {})))
          .digest('hex'),
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor,
        ...(itemKey === undefined ? {} : { itemKey }),
        ...(priority ? { priority: true as const } : {}),
        // Stored with the receipt, so a refusal names this file whichever process drains it.
        // A replay writes nothing and keeps the file of its first acceptance.
        firedSource: firedSource({ file: bindingFile, ...config }),
      },
      outcome: 'matched',
      bindings: [binding],
    })
    .catch((error: unknown) => {
      if (error instanceof SourceReceiptDigestConflictError)
        throw new Error(
          `Delivery ID '${options.deliveryId}' was already used with different inputs`,
          { cause: error }
        );
      throw error;
    });
  await drainReceipt(host, receipt.receiptId, hostId => drainHost(host, hostId, dispatch));
  await awaitOthersPreparation(host, receipt, wait);
  await writeFiredReceipt(host, receipt.receiptId);
}

async function triggerDrain(
  host: WorkflowHost,
  options: TriggerOptions,
  dispatch: TriggerDispatch
): Promise<void> {
  if (!options.host) throw new Error('Usage: archon trigger drain --host <configured-host>');
  const { holds } = await host.deps.store.listHolds();
  // A start a hold keeps is not admitted; the drain starts the rest.
  if (holds.length > 0)
    process.stderr.write(
      `Holds are set (${describeHolds(holds)}); the drain starts only what no hold keeps. See archon hold list.\n`
    );
  try {
    await drainHost(host, options.host, dispatch);
  } catch (error) {
    // The cause the drain recorded, which attention shows, not the error's count-only message.
    throw new Error(`The drain of host ${options.host} failed: ${hostDrainCause(error)}`, {
      cause: error,
    });
  }
  await writeJsonLine({ hostId: options.host, drained: true, holds });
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
      const resultOwnerId = run.parent_conversation_id ?? run.conversation_id;
      let resultPlatformType: string | undefined;
      if (resultOwnerId) {
        try {
          const resultOwner = await host.records.conversations.getConversationById(resultOwnerId);
          resultPlatformType = resultOwner?.platform_type;
        } catch (error) {
          createLogger('cli.trigger').warn(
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
  const runId =
    value.status === 'admitted'
      ? value.launch.run.id
      : value.blocker?.kind === 'run'
        ? value.blocker.id
        : null;
  await writeJsonLine({
    ...value,
    requestedBy: await requestedBy(host, value.launch.run.metadata),
    usageLimit: await heldForUsageLimit(host, value),
    run: runId
      ? {
          ...(value.status === 'admitted' ? await inspectedRun(host, runId) : {}),
          id: runId,
          status: value.status === 'admitted' ? value.runStatus : value.blockerRunStatus,
          inspectCommand: `archon workflow get ${runId}`,
          recovery: {
            ...(value.status === 'admitted' && value.runStatus === 'pending'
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
            prerequisite:
              'Verify the exact execution owner and its descendants have stopped. Age or an unreachable endpoint is not proof.',
            abandonCommand: spellRunCommand(CLI_WORKFLOW_SURFACE, 'abandon', runId),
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

async function addTrigger(args: string[]): Promise<void> {
  const [file, ...rest] = args;
  if (file === undefined || rest.length > 0) throw new Error('Usage: archon trigger add <file>');
  await writeJsonLine({ added: await addTriggerFile(resolve(file), getTriggersPath()) });
}

async function removeTrigger(args: string[]): Promise<void> {
  const [id, ...rest] = args;
  if (id === undefined || rest.length > 0)
    throw new Error('Usage: archon trigger remove <binding-id>');
  await writeJsonLine({ removed: await removeTriggerFile(id, getTriggersPath()) });
}

export interface TriggerDependencies {
  /** Hands an admitted request to its executor; by default `trigger execute` in this process. */
  dispatch?: TriggerDispatch;
  /** The environment `fire` reads the calling node's identity from; by default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** The scheduler `check` and `schedule` use; by default this host's. */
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
): Promise<number | void> {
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
 * Runs one `archon trigger` action. `check` returns its exit status after printing its report;
 * every other action returns nothing and throws on failure.
 */
export async function triggerCommand(
  host: WorkflowHost,
  action: string | undefined,
  args: string[],
  options: TriggerOptions,
  dependencies: TriggerDependencies = {}
): Promise<number | void> {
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
      return addTrigger(args);
    case 'remove':
      return removeTrigger(args);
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
        dependencies.preparationWait ?? PREPARATION_WAIT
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
      throw new Error(
        'Usage: archon trigger <fire|retry|drain|execute|list|add|remove|check|inspect|withdraw|recover-preparation|schedule|whoami>'
      );
  }
}
