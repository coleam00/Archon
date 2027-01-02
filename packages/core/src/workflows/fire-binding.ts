/**
 * Firing a binding: the one way a trigger file's start is recorded by itself, because somebody
 * asked for it (`archon trigger fire`), an operation found the file (`itemOrder`), its clock
 * time came (`clock-pass`), or something new needs someone (`attention-rules`).
 * It checks the file's binding, settles the item the start is on, and accepts the receipt;
 * draining the host the receipt names is the caller's.
 */
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { DryRunFire } from '@archon/workflows/dry-run/fires';
import { getItemCommand } from '@archon/workflows/item-get-command';
import { readRunItemId } from '@archon/workflows/item-of-run';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import { projectLabel } from '@archon/workflows/schemas/registered-project';
import {
  readsItemAnswers,
  readsLinkedEntry,
  readsRunInput,
} from '@archon/workflows/schemas/binding-input-source';
import {
  mappedItemKey,
  requestingRun,
  RUN_SOURCE_ACTOR,
  TIMER_SOURCE_ACTOR,
  triggerConfigSchema,
  type ItemMapping,
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
  type TriggerConfig,
} from '@archon/workflows/schemas/resource-start';
import type { AttentionStartGuard } from '@archon/workflows/schemas/attention-rule';
import type { StartOverrides } from '@archon/workflows/schemas/start-overrides';
import {
  registeredProjectKeyForPath,
  resolveCodebaseForPath,
} from '../services/codebase-checkout-resolver';
import {
  type BindingRefusal,
  bindingRefusal,
  judgeDelivery,
  knownUserIn,
  refusalText,
} from './binding-acceptance';
import type { WorkflowHost } from './host-store';
import { findOrRegisterCodebase } from './resource-start-host';
import type { ClockTime } from './clock-times';
import { triggerRevision, type BindingInputSource } from './run-ended';
import { deliveryReceiptId } from './seen-markers';
import { onBindingOf, type OnBinding } from './trigger-files';
import { bindingSource } from './trigger-fixes';

/**
 * Why a fire was refused: the binding cannot start as asked, its delivery id was used with other
 * inputs, or it asks for priority and names no item, which is a wrong use of the flag.
 */
export type FireRefusalCode = 'fire_refused' | 'delivery_conflict' | 'priority_without_item';

/** A fire that cannot be recorded as asked, with why. Nothing was recorded or started. */
export class FireRefusedError extends Error {
  /** The message without its remedy, for a caller that gives one of its own. */
  readonly problem: string;
  constructor(
    readonly code: FireRefusalCode,
    message: string,
    options?: ErrorOptions & { problem?: string }
  ) {
    super(message, options);
    this.name = 'FireRefusedError';
    this.problem = options?.problem ?? message;
  }
}

type FireHost = Pick<WorkflowHost, 'deps' | 'records'>;

/** One fire of a parsed trigger file. */
export interface BindingFire {
  file: string;
  config: TriggerConfig;
  eventInputs: ResourceStartBindingIntent['eventInputs'];
  /** The item named for the start, over the binding's own mapping. */
  item?: string;
  /** Start on no item, whatever the binding maps or the calling run is on. */
  noItem?: boolean;
  /** Give the start's item priority when the fire is first accepted. */
  priority?: boolean;
  /** A fire with one is accepted once; another with the same inputs replays its receipt. */
  deliveryId?: string;
  /**
   * The config and models the start runs on, read once it is known whether the delivery is
   * already recorded, which keeps the choices of its first acceptance.
   */
  startOverrides?: (recorded: boolean) => Promise<StartOverrides | undefined>;
  /**
   * Record the start only while its item has this many receipts, as the caller counted before it
   * decided (`IStartAcceptanceStore`); `ItemStartsMovedError` when it no longer has.
   */
  startsSeen?: number;
  /**
   * Record the start in one write with what its attention rule then remembers
   * (`acceptAttentionStart`); `AttentionRuleMovedError` when another look was first.
   */
  attentionRule?: AttentionStartGuard;
  /**
   * The time of the file's `clock` the fire is for. It names the delivery, and the input
   * `clock.input` names receives it; `eventInputs` and `deliveryId` are not read.
   */
  clockTime?: ClockTime;
  /**
   * What fires it: the run and node it comes from, known to this store; the binding's timer, as
   * for each time of its `clock` and each start of its `attention`; or null for anyone else outside a run.
   */
  caller: { kind: 'run'; runId: string; nodePath: string } | { kind: 'timer' } | null;
}

/** A parsed trigger file a fire accepts; throws naming what is wrong. */
export function fireConfig(json: unknown): TriggerConfig {
  const value = triggerConfigSchema.safeParse(json);
  if (!value.success)
    throw new Error(
      `Invalid trigger configuration fields: ${value.error.issues.map(issue => issue.path.join('.')).join(', ')}`
    );
  if (!isAbsolute(value.data.binding.launch.cwd))
    throw new Error('Trigger execution cwd must be absolute.');
  return value.data;
}

function refusedFire(refusal: BindingRefusal): FireRefusedError {
  return new FireRefusedError('fire_refused', refusalText(refusal), {
    problem: `${refusal.problem}.`,
  });
}

/** A start runs as its binding's user, so a fire of one naming an unknown user is refused. */
export async function assertKnownRunAsUser(
  host: { records: { users: Pick<WorkflowHost['records']['users'], 'getUserById'> } },
  config: TriggerConfig
): Promise<void> {
  const refusal = await bindingRefusal(config.binding, knownUserIn(host.records.users));
  if (refusal !== null) throw refusedFire(refusal);
}

/** Where an operator reads by hand what `source` passes a stage; `run` stands for the run's id. */
function whereRead(source: BindingInputSource, run: string): string {
  const inRun = `in archon workflow get ${run} --json`;
  const onItem = `in ${getItemCommand({ run })} --json`;
  if ('answers' in source) return `the answers ${onItem} of kind 'ask' whose runId is ${run}`;
  if (readsItemAnswers(source))
    return `the answers ${onItem}, leaving out those of kind 'asks_settled' and each ruling whose withdrawn is not null`;
  if (readsRunInput(source)) return `inputs.${source.input} ${inRun}`;
  if ('item' in source) return "the item's key";
  // Unreachable: only a linked start reads `{entry}`, and it takes no checkout.
  if (readsLinkedEntry(source)) throw new Error('A start that takes a checkout reads no entry');
  const result = `result.value ${inRun}`;
  return source.result === '' ? result : `JSON Pointer '${source.result}' in ${result}`;
}

/**
 * What to pass a stage started by hand in place of a refused fire: each input the rule gives it
 * and where its value is read, or nothing for a rule that gives none. A fixed input is named
 * without its value, which may be a secret. `run` stands for the id of the run the rule reads.
 */
function inputsToPass({ binding, trigger }: OnBinding, run: string): string {
  const sources: Readonly<Record<string, BindingInputSource>> = trigger.inputs ?? {};
  // A mapped input replaces a fixed one of the same name, as at a start by the rule.
  const fixed = Object.keys(binding.launch.inputs).filter(name => !Object.hasOwn(sources, name));
  const places = [
    ...Object.entries(sources).map(([name, source]) => `${name}: ${whereRead(source, run)}`),
    ...fixed.map(name => `${name}: binding.launch.inputs in the trigger file`),
  ];
  if (places.length === 0) return '';
  return ` --adopt carries the checkout and no inputs, so pass --input <name>=<value> (or --input-file <name>=<path>) for each input the rule gives the stage. Where a value is in ${run}, read it there even when --adopt names another run. ${places.join('; ')}.`;
}

/**
 * A fire has no ended, failed or asking run to take the checkout from; starting the stage
 * anyway would cut it from the base branch, which is the one place such a binding must never run.
 */
function assertOwnCheckout(file: string, config: TriggerConfig): void {
  const source = onBindingOf(file, config);
  if (source?.trigger.checkout === undefined) return;
  const { workflowName } = config.binding.launch;
  switch (source.kind) {
    case 'runEnded':
      throw new FireRefusedError(
        'fire_refused',
        `${file} takes its checkout from the run that ended (on.runEnded.checkout), so a fire has none to give it. To start '${workflowName}' on a run's checkout by hand, run archon workflow run --workflow ${workflowName} --project <project> --adopt <run-id> --item <key>, naming the run that holds the branch: after a read-only check, the run in the check's checkout.from (archon workflow get <check-run-id> --json), not the check.${inputsToPass(source, '<ended-run-id>')}`
      );
    case 'asksSettled':
      throw new FireRefusedError(
        'fire_refused',
        `${file} takes its checkout from the run that left the asks (on.asksSettled.checkout), so a fire has none to give it. To start '${workflowName}' on that checkout by hand, run archon workflow run --workflow ${workflowName} --project <project> --adopt <holder-run-id> --item <key>, naming the run that holds the checkout: checkout.left.runId in archon workflow get <asking-run-id> --json, which after a read-only asking stage is the run it was given, not the asking run. When checkout.left has refused, or is null, no checkout is left: run the asking workflow again on the item.${inputsToPass(source, '<asking-run-id>')}`
      );
    case 'runFailed':
      throw new FireRefusedError(
        'fire_refused',
        `${file} takes its checkout from the run that failed (on.runFailed.checkout), so a fire has none to give it. To start '${workflowName}' on that checkout by hand, run archon workflow run --workflow ${workflowName} --project <project> --adopt <run-id> --item <key>, naming the run that holds the checkout: the failed run, or, when checkout.copy in archon workflow get <failed-run-id> --json is true, the run in checkout.from.${inputsToPass(source, '<failed-run-id>')}`
      );
    case 'limitUsedUp':
      throw new FireRefusedError(
        'fire_refused',
        `${file} takes its checkout from the run whose start hit the limit (on.limitUsedUp.checkout), so a fire has none to give it.${inputsToPass(source, '<ended-run-id>')}`
      );
    default:
      source satisfies never;
  }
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
  host: FireHost,
  sourceActor: SourceReceiptInput['sourceActor'],
  cwd: string
): Promise<string | undefined> {
  const caller = requestingRun(sourceActor);
  if (!caller) return undefined;
  const itemId = await readRunItemId(host.deps.store, caller.runId);
  const item = itemId === null ? null : await host.deps.store.getItem(itemId);
  if (!item) return undefined;
  const project = await registeredProjectKeyForPath(cwd, host.records.codebases);
  if (project === item.projectKey) return item.key;
  const named = async (key: string) =>
    projectLabel(key, await host.deps.store.getProjectByKey(key));
  const on = `This run is on item '${item.key}' in project '${await named(item.projectKey)}'`;
  if (project === null)
    throw new FireRefusedError(
      'fire_refused',
      `${on}, but the fired start's checkout (${cwd}) is not a registered project, so it cannot be that item's project. The start cannot inherit the item: pass --item <key> to name its item there, or --no-item to start it on no item.`
    );
  throw new FireRefusedError(
    'fire_refused',
    `${on}, but the fired start runs in project '${await named(project)}'. An item belongs to one project, so the start cannot inherit it: pass --item <key> to name its item there, or --no-item to start it on no item.`
  );
}

/** Refuses `--priority` on a start that is on no item, as there is nothing to give it to. */
function assertPriorityItem(itemKey: string | undefined): asserts itemKey is string {
  if (itemKey === undefined)
    throw new FireRefusedError(
      'priority_without_item',
      '--priority needs an item: pass --item <key>. Nothing was recorded or started.'
    );
}

/**
 * Whether the fire asks its acceptance to give the item priority. The acceptance that records
 * the delivery writes it, so the item must be known and its checkout's project registered
 * first, as preparation would register it. A recorded delivery replays and gives nothing.
 */
async function firePriority(
  host: FireHost,
  asked: boolean,
  recorded: boolean,
  itemKey: string | undefined,
  cwd: string
): Promise<boolean> {
  if (!asked || recorded) return false;
  assertPriorityItem(itemKey);
  await findOrRegisterCodebase(
    host,
    cwd,
    await resolveCodebaseForPath(cwd, host.records.codebases)
  );
  return true;
}

/**
 * The item a binding's own `item` mapping makes of the fire's inputs. Inputs that name none
 * refuse the fire, so a start never falls through to no item.
 */
export function boundItemKey(
  { item, binding }: Pick<TriggerConfig, 'binding'> & { item: ItemMapping },
  inputs: Readonly<Record<string, unknown>>
): string {
  const mapped = mappedItemKey(
    item,
    Object.hasOwn(inputs, item.field) ? inputs[item.field] : undefined
  );
  if (!mapped.ok)
    throw new FireRefusedError(
      'fire_refused',
      `Binding '${binding.bindingId}' names its item from the fire's --inputs or --input, but its ${mapped.reason}. Nothing was recorded or started.`
    );
  return mapped.key;
}

/**
 * The item a fire's start is on: the one it names (`--item`) first, none with `--no-item`, then
 * the binding's `item` mapping read from the event inputs, then the calling run's item, read
 * through `inherited` only when nothing before it decides. A binding that maps its item never
 * inherits one, and a fire whose inputs cannot name the item is refused before anything
 * is recorded. A recorded delivery keeps its first acceptance's item, so only `--item` and
 * `--no-item` are read for it. `config` is null for a rule that was not looked up: its mapping
 * is unknown, so `inherited` answers for that too.
 */
export async function fireItemKey(fire: {
  config: TriggerConfig | null;
  explicit: string | undefined;
  noItem: boolean;
  eventInputs: Readonly<Record<string, unknown>> | undefined;
  recorded: boolean;
  inherited: () => Promise<string | undefined>;
}): Promise<string | undefined> {
  const { config } = fire;
  if (fire.noItem) return undefined;
  if (fire.explicit !== undefined || fire.recorded) return fire.explicit;
  if (config?.item === undefined) return fire.inherited();
  return boundItemKey({ ...config, item: config.item }, fire.eventInputs ?? {});
}

const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex');

/** What a fire's receipt is told apart by, when it happened, and the event inputs it brings. */
function occurrenceOf({ config, clockTime, eventInputs, deliveryId }: BindingFire): {
  receipt: Pick<SourceReceiptInput, 'id' | 'contentDigest' | 'occurredAt'> & {
    deliveryId: string | null;
  };
  eventInputs: BindingFire['eventInputs'];
} {
  if (clockTime === undefined)
    return {
      receipt: {
        id: randomUUID(),
        deliveryId: deliveryId ?? null,
        contentDigest: digestOf(
          JSON.stringify(deliveryId === undefined ? config : (eventInputs ?? {}))
        ),
        occurredAt: null,
      },
      eventInputs,
    };
  const input = config.clock?.input;
  return {
    receipt: {
      id: deliveryReceiptId(config.sourceInstanceId, clockTime.deliveryId),
      deliveryId: clockTime.deliveryId,
      // The time alone: two hosts whose files name other inputs still start it once.
      contentDigest: digestOf(clockTime.deliveryId),
      occurredAt: clockTime.instant,
    },
    eventInputs: input === undefined ? undefined : { [input]: clockTime.scheduledFor },
  };
}

/**
 * The item of a fire as far as it is settled without an install, for a dry run, whose run has no
 * item and which looks up no rule (`source` is null then). `unsettled` is an item the rule's
 * mapping or the calling run would decide.
 * @throws FireRefusedError for what the binding file or the flags alone refuse.
 */
export async function fireItemWithoutInstall(
  fire: Pick<BindingFire, 'item' | 'noItem' | 'priority' | 'eventInputs'> & {
    source: Pick<BindingFire, 'file' | 'config'> | null;
  }
): Promise<DryRunFire['item']> {
  const { source } = fire;
  if (source !== null) assertOwnCheckout(source.file, source.config);
  let settled = true;
  const key = await fireItemKey({
    config: source?.config ?? null,
    explicit: fire.item,
    noItem: fire.noItem === true,
    eventInputs: fire.eventInputs,
    recorded: false,
    inherited: async () => {
      settled = false;
      return undefined;
    },
  });
  if (!settled) return { kind: 'unsettled' };
  if (fire.priority === true) assertPriorityItem(key);
  return key === undefined ? { kind: 'none' } : { kind: 'key', key };
}

/**
 * The receipt's source actor for a fire by `caller`: the started run and an operator can follow
 * the chain from the run that fired, and a timer's failures are one entry in attention.
 */
function firedBy(
  caller: BindingFire['caller'],
  { binding }: TriggerConfig
): SourceReceiptInput['sourceActor'] {
  if (caller === null) return null;
  return caller.kind === 'timer'
    ? { source: TIMER_SOURCE_ACTOR, id: binding.bindingId }
    : { source: RUN_SOURCE_ACTOR, id: caller.runId, display: caller.nodePath };
}

/** Write the acceptance under the guard its caller decided it with, when it names one. */
function acceptFire(
  store: FireHost['deps']['store'],
  acceptance: SourceReceiptAcceptance,
  { startsSeen, attentionRule }: BindingFire
): Promise<{ receiptId: string; replay: boolean }> {
  if (attentionRule !== undefined) return store.acceptAttentionStart(acceptance, attentionRule);
  return startsSeen === undefined
    ? store.acceptStartReceipt(acceptance)
    : store.acceptStartReceiptIfUnmoved(acceptance, startsSeen);
}

/**
 * Record the fire's start as a receipt, or replay the one its delivery already has.
 * @throws FireRefusedError when it cannot be recorded as asked.
 */
export async function fireBinding(
  host: FireHost,
  fire: BindingFire
): Promise<{ receiptId: string; replay: boolean; acceptance: SourceReceiptAcceptance }> {
  const { file, config, caller } = fire;
  const { receipt: occurrence, eventInputs } = occurrenceOf(fire);
  const { deliveryId } = occurrence;
  const { store } = host.deps;
  assertOwnCheckout(file, config);
  const sourceActor = firedBy(caller, config);
  const {
    recorded,
    refused: [refused],
  } = await judgeDelivery(
    { sourceInstanceId: config.sourceInstanceId, deliveryId },
    [config.binding],
    {
      isKnownUser: knownUserIn(host.records.users),
      hasDeliveryReceipt: (source, id) => store.hasStartReceiptForDelivery(source, id),
    }
  );
  if (refused !== undefined) throw refusedFire(refused.refusal);
  const startOverrides = await fire.startOverrides?.(recorded);
  const { cwd } = config.binding.launch;
  const itemKey = await fireItemKey({
    config,
    explicit: fire.item,
    noItem: fire.noItem === true,
    eventInputs,
    recorded,
    inherited: () => inheritedItemKey(host, sourceActor, cwd),
  });
  const priority = await firePriority(host, fire.priority === true, recorded, itemKey, cwd);
  const acceptance: SourceReceiptAcceptance = {
    receipt: {
      ...occurrence,
      sourceInstanceId: config.sourceInstanceId,
      receivedAt: new Date().toISOString(),
      sourceActor,
      ...(itemKey === undefined ? {} : { itemKey }),
      ...(priority ? { priority: true as const } : {}),
      // Stored with the receipt, so a refusal names this file whichever process drains it.
      // A replay writes nothing and keeps the file of its first acceptance.
      firedSource: bindingSource({ file, ...config }),
    },
    outcome: 'matched',
    bindings: [
      {
        ...config.binding,
        ...(eventInputs !== undefined ? { eventInputs } : {}),
        ...(startOverrides === undefined ? {} : { startOverrides }),
        bindingRevision: triggerRevision(config),
      },
    ],
  };
  try {
    return { ...(await acceptFire(store, acceptance, fire)), acceptance };
  } catch (error) {
    if (error instanceof SourceReceiptDigestConflictError)
      throw new FireRefusedError(
        'delivery_conflict',
        `Delivery ID '${deliveryId}' was already used with different inputs`,
        { cause: error }
      );
    throw error;
  }
}
