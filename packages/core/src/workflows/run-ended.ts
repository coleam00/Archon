/**
 * Run-ended bindings: a trigger file in `ARCHON_HOME/triggers/` with `on.runEnded` starts
 * its binding when a run of the named workflow completes with the named outcome on an
 * item, on that item or, with `linked`, on the items linked to it (with `linked.items`,
 * only those of them the ended run names in its result). The receipts built
 * here are written by the write that completes the run, so a start exists exactly when
 * the end does, and then go through the one start path: preparation, admission, capacity
 * and the item. A linked start is matched here and resolved by that write, which alone
 * can read the links as they are when the run completes.
 *
 * The deployment owns these files. They are read from the install's home only, never
 * from a repository, and fresh at every completion, so removing a file turns it off.
 * The same files hold asks-settled bindings (`asks-settled.ts`); this module reads both
 * forms and builds the receipt either form writes.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { RunEnd, RunEndedFacts, RunEndedStarts } from '@archon/workflows/deps';
import { resolveJsonPointer } from '@archon/workflows/json-pointer';
import type { JsonValue } from '@archon/workflows/output-ref';
import {
  RUN_ENDED_SOURCE_ACTOR,
  sourceReceiptAcceptanceSchema,
  type LinkedRunEndedStart,
  type ResourceStartBindingIntent,
  type RunEndedLinked,
  type AsksSettledTrigger,
  type RunEndedTrigger,
  type RunFailedTrigger,
  type SourceReceiptAcceptance,
  type SourceReceiptInput,
  type TriggerConfig,
  withCheckoutFrom,
} from '@archon/workflows/schemas/resource-start';
import {
  ITEM_KEY_MAX_LENGTH,
  itemKeySchema,
  type WorkflowItem,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { outcomeValues } from '@archon/workflows/completed-outcome';
import type { EndedCheckout } from '@archon/workflows/schemas/resource-start';
import type { StartReceiptInspection } from '@archon/workflows/resource-start-store';
import { readCompletedRunResult } from '@archon/workflows/run-result';
import {
  readSubrunMetadata,
  type StartRefusalReason,
  type TriggerFileReport,
} from '@archon/workflows/schemas/run-metadata';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { AttentionRead } from '@archon/workflows/schemas/attention-degraded';
import {
  readsItemAnswers,
  type AsksSettledInputSource,
  type RunEndedInputSource,
} from '@archon/workflows/schemas/binding-input-source';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import { undeclaredInputReads } from './declared-inputs';
import { itemAnswers, type ItemAnswers } from './item-answers';

export {
  getTriggersPath,
  type OnBindingFile,
  type RunEndedBinding,
  type AsksSettledBinding,
  type OnBinding,
  type OnBindings,
  type UnreadTriggerFile,
  readOnBindings,
  readTriggerFileHosts,
  type StartFileEntry,
  type StartFiles,
  startFileKey,
  readStartFiles,
  readAsksSettledBindings,
} from './trigger-files';
import {
  bindingReport,
  readOnBindings,
  type OnBinding,
  type OnBindingFile,
  type RunEndedBinding,
  type UnreadTriggerFile,
} from './trigger-files';

/**
 * Why a binding for this ended workflow cannot be read against it: an outcome it does not
 * declare, or an input read it does not declare. `trigger check` and `pack graph` report
 * them; at a completion an undeclared input read refuses the binding's own start.
 */
export function runEndedBindingProblems(
  runEnded: RunEndedTrigger,
  ended: Pick<RunEndedFacts, 'declaredInputs' | 'outcomeForm'>
): string[] {
  const problems: string[] = [];
  const form = ended.outcomeForm;
  const values = outcomeValues(form);
  if (!values.includes(runEnded.outcome))
    problems.push(
      `outcome '${runEnded.outcome}' is not one '${runEnded.workflowName}' completes with (${values.map(value => `'${value}'`).join(', ')})`
    );
  problems.push(
    ...undeclaredInputReads(runEnded.inputs, runEnded.workflowName, ended.declaredInputs)
  );
  return problems;
}

/**
 * What a binding's inputs read from: the run's own inputs and result, for a run-ended
 * binding the key of the run's item, for an asks-settled binding the settled answers, and
 * the item's answers when a binding reads them. `gone` names why the run's inputs and
 * result cannot be read (its row was deleted), so a binding that reads them starts
 * nothing; the answers belong to the item and outlive the run.
 */
export type MappedSources =
  | {
      inputs: Readonly<Record<string, JsonValue>>;
      result: JsonValue | undefined;
      itemKey?: string;
      /** The started item's own entry of `linked.items`, for a start that names its items. */
      entry?: JsonValue;
      answers?: JsonValue;
      itemAnswers?: ItemAnswers;
    }
  | { gone: string; answers?: JsonValue; itemAnswers?: ItemAnswers };

type BindingInputSource = RunEndedInputSource | AsksSettledInputSource;

/** The target inputs a binding maps, or the first that did not resolve. */
export function mappedInputs(
  sources: Readonly<Record<string, BindingInputSource>> | undefined,
  from: MappedSources
): { inputs: Record<string, JsonValue> } | { missing: string } {
  const inputs: Record<string, JsonValue> = {};
  for (const [target, source] of Object.entries(sources ?? {})) {
    const value = mappedValue(source, from);
    if (typeof value === 'string') return { missing: `Input '${target}': ${value}` };
    // A declared input the run was not given passes nothing; the target's own
    // declaration decides at preparation whether that start can run.
    if (value.value !== undefined) inputs[target] = value.value;
  }
  return { inputs };
}

/** One source's value, possibly nothing, or why it cannot be read. */
function mappedValue(
  source: BindingInputSource,
  from: MappedSources
): { value: JsonValue | undefined } | string {
  // `{answers}` parses only in an asks-settled binding, which always passes them.
  if ('answers' in source)
    return from.answers === undefined ? 'there are no answers to read' : { value: from.answers };
  if (readsItemAnswers(source)) {
    if (from.itemAnswers === undefined) return 'there are no item answers to read';
    return 'unreadable' in from.itemAnswers
      ? from.itemAnswers.unreadable
      : { value: from.itemAnswers.entries };
  }
  if ('gone' in from) return from.gone;
  // `{item: 'key'}` parses only in a run-ended binding, which always passes the key.
  if ('item' in source)
    return from.itemKey === undefined ? 'there is no item key to read' : { value: from.itemKey };
  if ('input' in source) return { value: from.inputs[source.input] };
  // `{entry}` parses only in a linked run-ended binding with `items`, which passes the entry.
  if ('entry' in source) return pointed(from.entry, source.entry, 'entry');
  return pointed(from.result, source.result, 'result');
}

/** What `pointer` names in `from`, or why it names nothing. */
function pointed(
  from: JsonValue | undefined,
  pointer: string,
  what: 'entry' | 'result'
): { value: JsonValue } | string {
  const value = from === undefined ? undefined : resolveJsonPointer(from, pointer);
  return value === undefined ? `${what} pointer '${pointer}' did not resolve` : { value };
}

export interface RunEndedStartsDependencies {
  /** The directory the trigger files are read from: `ARCHON_HOME/triggers`. */
  triggersDirectory: () => string;
  getItem: (id: string) => Promise<WorkflowItem | null>;
  /**
   * The project a start from `cwd` runs in, or null when none is registered there or the
   * path is gone (see `launchProjectKey`).
   */
  projectKeyOf: (cwd: string) => Promise<string | null>;
  /**
   * The checkout the ended run left, for a binding with `checkout: "ended-run"` (or, at
   * the completion of an asking run, `checkout: "asking-run"`). Read at most once per
   * completion, and only when such a binding matches.
   */
  endedCheckout: (run: WorkflowRun) => Promise<EndedCheckout>;
  /**
   * Every ask on an item, in the order they were left, for a binding that reads `{item: 'answers'}`. Read
   * at most once per completion, and only when such a binding matches.
   */
  listItemAsks: (itemId: string) => Promise<AttentionRead<StoredItemAsk>[]>;
  now?: () => Date;
}

/**
 * The starts the completion of `ended` causes. Only a run on an item causes starts (a
 * `workflow:` child is created with no item). A binding matches when it names the run's
 * workflow and outcome and launches in the item's project. Each match on the same item
 * gets its own receipt, keyed by the binding's source and the ended run, so a replayed
 * completion could never start it twice even if it reached the store. A match with
 * `linked` becomes a linked start, which the completing write turns into a receipt on
 * each item linked to this one, or with `linked.items` on each of those the run named.
 *
 * A broken binding refuses only its own start: a match that reads an input the ended
 * workflow does not declare is a refused receipt naming its file, and a binding whose
 * outcome the workflow does not declare matches no end (`trigger check` reports both). A
 * trigger file that does not read fails nothing: the ones that may bind this end
 * (`mayBindEnd`) are returned in `unread`, for the completion to record on its item.
 */
export function createRunEndedStarts(
  dependencies: RunEndedStartsDependencies
): (ended: RunEnd) => Promise<RunEndedStarts> {
  return async ended => {
    const { run } = ended;
    const none = { receipts: [], linked: [], unread: [] };
    if (!run.item_id) return none;
    const read = await readOnBindings(dependencies.triggersDirectory());
    const unread = read.unread
      .filter(file => mayBindEnd(file, run.workflow_name))
      .map(({ file, reason, fix }) => ({ file, reason, fix }));
    // A completion with no outcome matches no run-ended binding; its unread files still count.
    if (!('outcome' in ended)) return { ...none, unread };
    const candidates = read.bindings.flatMap(candidate =>
      'runEnded' in candidate && candidate.runEnded.workflowName === run.workflow_name
        ? [candidate]
        : []
    );
    if (candidates.length === 0) return { ...none, unread };
    const item = await dependencies.getItem(run.item_id);
    if (!item) throw new Error(`Run '${run.id}' names item '${run.item_id}', which is missing`);
    const receipts: SourceReceiptAcceptance[] = [];
    const linked: LinkedRunEndedStart[] = [];
    let checkout: Promise<EndedCheckout> | undefined;
    const endedCheckout = (): Promise<EndedCheckout> =>
      (checkout ??= dependencies.endedCheckout(run));
    let answers: Promise<ItemAnswers> | undefined;
    const answersOnItem = (): Promise<ItemAnswers> =>
      (answers ??= dependencies.listItemAsks(item.id).then(itemAnswers));
    const now = dependencies.now?.() ?? new Date();
    for (const candidate of candidates) {
      if (!(await bindingMatches(candidate, ended, item, dependencies))) continue;
      const problems = undeclaredInputReads(
        candidate.runEnded.inputs,
        candidate.runEnded.workflowName,
        ended.declaredInputs
      ).join('; ');
      const start =
        problems !== ''
          ? {
              receipt: bindingReceipt(
                candidate,
                { deliveryId: run.id, sourceActor: runEndedActor(ended), itemKey: item.key },
                { missing: problems },
                undefined,
                now
              ),
            }
          : await matchedStart(candidate, ended, item, now, { endedCheckout, answersOnItem });
      if (start && 'receipt' in start) receipts.push(start.receipt);
      else if (start) linked.push(start.linked);
    }
    return { receipts, linked, unread };
  };
}

/**
 * Whether a trigger file that does not read may bind what the end of a run of `workflowName`
 * hands on: a start from its end, or from the asks it leaves, which may need the checkout the
 * run ends on. It names that workflow loosely, or no `on` workflow a reader can tell. A file
 * that names another workflow is about that one's end, and its own end records it; a
 * run-failed file is about a failure, which attention lists as it is.
 */
export function mayBindEnd(file: UnreadTriggerFile, workflowName: string): boolean {
  const on = file.loose.on;
  if (on?.kind === 'runFailed') return false;
  return on?.workflowName === undefined || on.workflowName === workflowName;
}

/**
 * What a matched binding causes: a receipt on the ended run's item, a linked start for
 * the completing write to resolve, or nothing when the run names no items to start.
 */
async function matchedStart(
  candidate: RunEndedBinding,
  ended: RunEndedFacts,
  item: WorkflowItem,
  now: Date,
  read: {
    endedCheckout: () => Promise<EndedCheckout>;
    answersOnItem: () => Promise<ItemAnswers>;
  }
): Promise<{ receipt: SourceReceiptAcceptance } | { linked: LinkedRunEndedStart } | undefined> {
  const link = candidate.runEnded.linked;
  if (link?.items !== undefined) {
    const named = namedLinkedStart(candidate, { ...link, items: link.items }, ended, item, now);
    if ('refused' in named) return { receipt: named.refused };
    return named.named.length > 0 ? { linked: named } : undefined;
  }
  const acceptance = await endedReceipt(candidate, ended, item, now, read);
  return link
    ? { linked: { link, endedRunId: ended.run.id, endedItemId: item.id, acceptance } }
    : { receipt: acceptance };
}

/** Whether one binding is about the end of `ended` on `item`. */
async function bindingMatches(
  candidate: RunEndedBinding,
  ended: RunEndedFacts,
  item: WorkflowItem,
  dependencies: RunEndedStartsDependencies
): Promise<boolean> {
  // A binding that launches in another project is not about this item, even when a
  // workflow there has the same name.
  const launchProject = await bindingProjectKey(candidate, dependencies);
  return bindsRunEnd(candidate.runEnded, launchProject, {
    workflowName: ended.run.workflow_name,
    outcome: ended.outcome.value,
    projectKey: item.projectKey,
  });
}

/**
 * Whether a run-ended binding launching in `launchProject` is about the end of a run of
 * `workflowName` with `outcome` on an item of `projectKey`: the matcher's rule, which the
 * rebuild of a waiting start (`rebuildRunEndedStart`) applies again.
 */
export function bindsRunEnd(
  runEnded: RunEndedTrigger,
  launchProject: string | null,
  end: { workflowName: string; outcome: string; projectKey: string }
): boolean {
  return (
    launchProject === end.projectKey &&
    runEnded.workflowName === end.workflowName &&
    runEnded.outcome === end.outcome
  );
}

/** What a rebuild reads a waiting start's recorded cause through. */
export interface RebuildReads {
  store: Pick<
    IWorkflowStore,
    | 'getWorkflowRun'
    | 'getItem'
    | 'getItemRuns'
    | 'listItemAsks'
    | 'listItemLinks'
    | 'listWorkflowEvents'
  >;
  projectKeyOf: (cwd: string) => Promise<string | null>;
  now: Date;
}

export type RebuiltStart =
  | { intent: ResourceStartBindingIntent }
  | { refused: { reason: StartRefusalReason; detail: string; binding?: TriggerFileReport } };

/**
 * A waiting start as `file` builds it now (`bindingReceipt`), keeping the item it was
 * matched for and its recorded checkout hand-off: the intent, or the refusal the receipt
 * would record — an input that does not map, or a checkout `file` newly takes that the
 * stored intent recorded no hand-off for.
 */
export function rebuiltStart(
  file: OnBinding,
  receipt: Pick<StartReceiptInspection, 'sourceActor' | 'itemKey'>,
  mapped: ReturnType<typeof mappedInputs>,
  stored: ResourceStartBindingIntent,
  now: Date
): RebuiltStart {
  const actor = receipt.sourceActor;
  if (!actor || receipt.itemKey === null)
    return {
      refused: { reason: 'launch_preparation_failed', detail: 'the receipt names no cause' },
    };
  if (onForm(file).checkout !== undefined && stored.checkoutFrom === undefined)
    return {
      refused: {
        reason: 'checkout_refused',
        detail: `${file.file} takes a checkout the waiting start recorded no hand-off for`,
      },
    };
  const built = bindingReceipt(
    file,
    { deliveryId: actor.id, sourceActor: actor, itemKey: receipt.itemKey },
    mapped,
    stored.checkoutFrom ? { handoff: stored.checkoutFrom } : undefined,
    now
  );
  const [intent] = built.bindings;
  if (!intent) {
    const refused = built.evaluatedBindings?.[0]?.refused;
    return {
      refused: {
        reason: refused?.reason ?? 'inputs_unmapped',
        detail: built.reason ?? `${file.file} starts nothing`,
        ...(refused?.binding === undefined ? {} : { binding: refused.binding }),
      },
    };
  }
  return { intent: stored.itemKey === undefined ? intent : { ...intent, itemKey: stored.itemKey } };
}

/**
 * A waiting run-ended start rebuilt from `file` and the end its receipt records, read as
 * the completing write read it (`runEndedFacts`), or refused when the run is gone or the
 * file no longer binds that end on the item it started.
 */
export async function rebuildRunEndedStart(
  file: RunEndedBinding,
  receipt: Pick<StartReceiptInspection, 'sourceActor' | 'itemKey'>,
  stored: ResourceStartBindingIntent,
  reads: RebuildReads
): Promise<RebuiltStart> {
  const runId = receipt.sourceActor?.id ?? '';
  const run = await reads.store.getWorkflowRun(runId);
  const item = run?.item_id ? await reads.store.getItem(run.item_id) : null;
  const end = run &&
    item && {
      workflowName: run.workflow_name,
      outcome: receipt.sourceActor?.display ?? '',
      projectKey: item.projectKey,
    };
  if (
    !run ||
    !item ||
    !end ||
    !bindsRunEnd(file.runEnded, await bindingProjectKey(file, reads), end)
  )
    return noLongerBinds(file, runId, receipt.itemKey);
  const sources = Object.values(file.runEnded.inputs ?? {});
  const result =
    file.runEnded.linked?.items !== undefined || sources.some(source => 'result' in source)
      ? readCompletedRunResult(run, await reads.store.listWorkflowEvents(run.id))
      : undefined;
  const value = result?.kind === 'result' ? result.value : undefined;
  const selected = await linkedSelection(file, receipt.itemKey, { runId, item, value }, reads);
  if ('refused' in selected) return selected;
  const { entry } = selected;
  const mapped = mappedInputs(file.runEnded.inputs, {
    // The run's `$INPUTS`, as `resolveRunInputs` reads them for the completing write.
    inputs: readSubrunMetadata(run.metadata).inputs ?? {},
    result: value,
    itemKey: item.key,
    ...(entry === undefined ? {} : { entry }),
    ...(sources.some(readsItemAnswers)
      ? { itemAnswers: itemAnswers(await reads.store.listItemAsks(item.id)) }
      : {}),
  });
  return rebuiltStart(file, receipt, mapped, stored, reads.now);
}

/**
 * Whether a rebuilt start still selects its item: an unlinked start the ended run's item, a
 * linked one an item that holds the file's link to it and, with `items`, that the run's list
 * names (its `entry`).
 */
async function linkedSelection(
  file: RunEndedBinding,
  itemKey: string | null,
  ended: { runId: string; item: { id: string; key: string }; value: JsonValue | undefined },
  reads: RebuildReads
): Promise<{ entry?: JsonValue } | Extract<RebuiltStart, { refused: unknown }>> {
  const { linked } = file.runEnded;
  const entries =
    linked?.items === undefined ? undefined : linkedEntries(ended.value, linked.items);
  // A list that does not read refused the whole selection on the ended run's item, as
  // `namedLinkedStart` did; deciding it before the item keeps that refusal's reason.
  if (typeof entries === 'string') return { refused: { reason: 'link_refused', detail: entries } };
  if ((linked !== undefined) !== (itemKey !== ended.item.key))
    return noLongerBinds(file, ended.runId, itemKey);
  if (!linked) return {};
  const entry = entries?.find(named => named.key === itemKey)?.entry;
  if (
    !(await holdsLink(reads, linked, ended.item.id, itemKey)) ||
    (linked.items !== undefined && entry === undefined)
  )
    return {
      refused: {
        reason: 'link_refused',
        detail: `${file.file} no longer starts item '${itemKey}' over its ${linked.kind} link`,
      },
    };
  return entry === undefined ? {} : { entry };
}

function noLongerBinds(
  file: RunEndedBinding,
  runId: string,
  itemKey: string | null
): Extract<RebuiltStart, { refused: unknown }> {
  return {
    refused: {
      reason: 'launch_preparation_failed',
      detail: `${file.file} no longer binds the end of run '${runId}' on item '${itemKey}'`,
    },
  };
}

/** Whether `holderKey` holds an active `link` to the ended item, as `holdersOf` reads it at completion. */
async function holdsLink(
  reads: RebuildReads,
  link: RunEndedLinked,
  endedItemId: string,
  holderKey: string | null
): Promise<boolean> {
  return (await reads.store.listItemLinks(endedItemId)).some(read => {
    if ('type' in read || read.ended !== null || read.kind !== link.kind) return false;
    const [holder, member] = link.holder === 'to' ? [read.to, read.from] : [read.from, read.to];
    return member.id === endedItemId && holder.key === holderKey;
  });
}

/** The receipt a matched binding writes for the end of `ended` on `item`. */
async function endedReceipt(
  candidate: RunEndedBinding,
  ended: RunEndedFacts,
  item: WorkflowItem,
  now: Date,
  read: {
    endedCheckout: () => Promise<EndedCheckout>;
    answersOnItem: () => Promise<ItemAnswers>;
  }
): Promise<SourceReceiptAcceptance> {
  const readsAnswers = Object.values(candidate.runEnded.inputs ?? {}).some(readsItemAnswers);
  return bindingReceipt(
    candidate,
    { deliveryId: ended.run.id, sourceActor: runEndedActor(ended), itemKey: item.key },
    mappedInputs(candidate.runEnded.inputs, {
      ...ended,
      itemKey: item.key,
      ...(readsAnswers ? { itemAnswers: await read.answersOnItem() } : {}),
    }),
    candidate.runEnded.checkout === undefined ? undefined : await read.endedCheckout(),
    now
  );
}

/**
 * The linked start of a matched binding with `linked.items`: one receipt per item the run
 * names, with the inputs its own entry maps, and the refusal the store writes on the ended
 * run's item instead when the named item holds no such link. A list that cannot be read
 * refuses the binding on the ended run's item and starts nothing: falling back to every
 * holder would start items the run did not name.
 */
function namedLinkedStart(
  candidate: RunEndedBinding,
  link: RunEndedLinked & { items: string },
  ended: RunEndedFacts,
  item: WorkflowItem,
  now: Date
): Extract<LinkedRunEndedStart, { named: unknown }> | { refused: SourceReceiptAcceptance } {
  const sourceActor = runEndedActor(ended);
  const refusal = (deliveryId: string, missing: string): SourceReceiptAcceptance =>
    bindingReceipt(
      candidate,
      { deliveryId, sourceActor, itemKey: item.key },
      { missing, reason: 'link_refused' },
      undefined,
      now
    );
  const entries = linkedEntries(ended.result, link.items);
  if (typeof entries === 'string') return { refused: refusal(ended.run.id, entries) };
  return {
    link,
    endedRunId: ended.run.id,
    endedItemId: item.id,
    named: entries.map(({ key, entry }) => ({
      key,
      // The store sets the delivery id from the holder it finds for `key`.
      acceptance: bindingReceipt(
        candidate,
        { deliveryId: ended.run.id, sourceActor, itemKey: key },
        mappedInputs(candidate.runEnded.inputs, { ...ended, itemKey: item.key, entry }),
        undefined,
        now
      ),
      unlinked: namingItem(
        refusal(
          `${ended.run.id}:unlinked:${key}`,
          `item '${key}' is named at linked.items '${link.items}' but holds no active ${link.kind} link (holder: ${link.holder}) to '${item.key}'`
        ),
        key
      ),
    })),
  };
}

/**
 * A refusal on the ended run's item that records the linked item it was for on its binding
 * (`itemKey`): the stop shows it on the ended run, the item it names lists it, and a retry
 * (`retry-start.ts`) rebuilds the start for that item once it holds the link.
 */
function namingItem(refused: SourceReceiptAcceptance, key: string): SourceReceiptAcceptance {
  return {
    ...refused,
    evaluatedBindings: refused.evaluatedBindings?.map(binding => ({ ...binding, itemKey: key })),
  };
}

/**
 * The entries of the list `pointer` holds in the run's result, each with its item key: an
 * entry is the key itself or an object with a string `key`. Or why the list cannot be read,
 * naming the pointer: the one refusal of the whole selection, at the completion and in a rebuild.
 */
export function linkedEntries(
  result: JsonValue | undefined,
  pointer: string
): { key: string; entry: JsonValue }[] | string {
  const why = listProblem(result, pointer);
  return typeof why === 'string' ? `linked.items '${pointer}' ${why}` : why;
}

function listProblem(
  result: JsonValue | undefined,
  pointer: string
): { key: string; entry: JsonValue }[] | string {
  const list = result === undefined ? undefined : resolveJsonPointer(result, pointer);
  if (list === undefined) return 'did not resolve';
  if (!Array.isArray(list)) return 'is not a list';
  const entries: { key: string; entry: JsonValue }[] = [];
  for (const [index, entry] of list.entries()) {
    const key =
      typeof entry === 'string'
        ? entry
        : entry !== null && typeof entry === 'object' && !Array.isArray(entry)
          ? entry.key
          : undefined;
    if (typeof key !== 'string' || !itemKeySchema.safeParse(key).success)
      return `entry ${String(index)} names no item key: it must be a key or an object with a string 'key' of 1 to ${String(ITEM_KEY_MAX_LENGTH)} characters`;
    if (entries.some(other => other.key === key)) return `names item '${key}' more than once`;
    entries.push({ key, entry });
  }
  return entries;
}

/** The source actor of a start a run's end caused: the run, and its outcome when it has one. */
function runEndedActor(ended: RunEndedFacts): NonNullable<SourceReceiptInput['sourceActor']> {
  return {
    source: RUN_ENDED_SOURCE_ACTOR,
    id: ended.run.id,
    ...(ended.outcome.value === '' ? {} : { display: ended.outcome.value }),
  };
}

/**
 * The project of a start from `cwd`, for a binding's launch: null when the path no longer
 * exists. A start cannot launch from a missing checkout in any project, so a stale file is
 * not about this item; refusing it would fail every item run of its workflow, whatever
 * project the run is in.
 */
export function launchProjectKey(
  registered: (cwd: string) => Promise<string | null>
): (cwd: string) => Promise<string | null> {
  return async cwd => (existsSync(cwd) ? registered(cwd) : null);
}

/** The project a binding launches in; a failure to resolve it names the file. */
export async function bindingProjectKey(
  candidate: OnBindingFile,
  dependencies: Pick<RunEndedStartsDependencies, 'projectKeyOf'>
): Promise<string | null> {
  try {
    return await dependencies.projectKeyOf(candidate.binding.launch.cwd);
  } catch (error) {
    throw new Error(
      `Trigger file ${candidate.file}: the project of binding.launch.cwd '${candidate.binding.launch.cwd}' could not be resolved: ${(error as Error).message}`,
      { cause: error }
    );
  }
}

/**
 * The receipt one matched binding writes: matched with the mapped inputs as event inputs,
 * or unmatched naming the input that did not resolve or the checkout that was refused.
 * Keyed by the binding's source and `deliveryId` (the run the start is about), so a replay
 * never starts it twice. `checkout` is given only for a binding that takes another run's
 * checkout (`checkout: "ended-run"` or `checkout: "asking-run"`).
 */
export function bindingReceipt(
  candidate: OnBinding,
  delivery: {
    deliveryId: string;
    sourceActor: NonNullable<SourceReceiptInput['sourceActor']>;
    itemKey: string;
  },
  /** `link_refused` when the items the run links to could not be read or hold no such link. */
  mapped: { inputs: Record<string, JsonValue> } | { missing: string; reason?: 'link_refused' },
  checkout: EndedCheckout | undefined,
  now: Date
): SourceReceiptAcceptance {
  const inputs = 'inputs' in mapped ? mapped.inputs : {};
  const refusal = startRefusal(mapped, checkout);
  const refused = refusal?.detail;
  const handoff = checkout && 'handoff' in checkout ? checkout.handoff : undefined;
  const content = refused ?? inputs;
  const receipt = {
    id: randomUUID(),
    sourceInstanceId: candidate.sourceInstanceId,
    deliveryId: delivery.deliveryId,
    contentDigest: createHash('sha256')
      .update(JSON.stringify(handoff && refused === undefined ? [content, handoff] : content))
      .digest('hex'),
    receivedAt: now.toISOString(),
    occurredAt: null,
    sourceActor: delivery.sourceActor,
    itemKey: delivery.itemKey,
  };
  if (refusal !== undefined) return refusedAcceptance(candidate, receipt, refusal, refusal.mapped);
  const bindingRevision = startRevision(candidate);
  const binding: ResourceStartBindingIntent = withCheckoutFrom(
    {
      ...candidate.binding,
      bindingRevision,
      ...(Object.keys(inputs).length > 0 ? { eventInputs: inputs } : {}),
    },
    handoff
  );
  return sourceReceiptAcceptanceSchema.parse({ receipt, outcome: 'matched', bindings: [binding] });
}

/**
 * Why a binding's start is refused at the hand-off, if it is: an input that did not map, or
 * a checkout that could not be handed on, which keeps the inputs that did map (`mapped`).
 */
function startRefusal(
  mapped: Parameters<typeof bindingReceipt>[2],
  checkout: EndedCheckout | undefined
): { reason: StartRefusalReason; detail: string; mapped?: Record<string, JsonValue> } | undefined {
  if ('missing' in mapped)
    return { reason: mapped.reason ?? 'inputs_unmapped', detail: mapped.missing };
  if (checkout && 'refused' in checkout)
    return {
      reason: 'checkout_refused',
      detail: `Checkout: ${checkout.refused}`,
      mapped: mapped.inputs,
    };
  return undefined;
}

/**
 * The receipt of a start `candidate` refused before it was prepared: unmatched, with its one
 * binding rejected for `refusal`, recorded with the binding as the file registers it, so a
 * retry (`retry-start.ts`) can rebuild it from that file while its revision is unchanged.
 * `mapped` is given when the inputs mapped before the refusal (a checkout that could not be
 * handed on): they are recorded as its event inputs, frozen as a start's are, and a retry
 * starts with them rather than mapping again.
 */
export function refusedAcceptance(
  candidate: OnBinding,
  receipt: SourceReceiptInput,
  refusal: { reason: StartRefusalReason; detail: string },
  mapped?: Record<string, JsonValue>
): SourceReceiptAcceptance {
  const bindingRevision = startRevision(candidate);
  return sourceReceiptAcceptanceSchema.parse({
    receipt,
    outcome: 'unmatched',
    // On the receipt as well as its binding, so `trigger list` shows why nothing started.
    reason: `${candidate.file}: ${refusal.detail}; '${candidate.binding.launch.workflowName}' was not started`,
    bindings: [],
    evaluatedBindings: [
      {
        bindingId: candidate.binding.bindingId,
        bindingRevision,
        status: 'rejected',
        reason: refusal.detail,
        refused: handoffRefusal(candidate, refusal.reason, refusal.detail),
        intent: {
          ...candidate.binding,
          bindingRevision,
          ...(mapped === undefined ? {} : { eventInputs: mapped }),
        },
      },
    ],
  });
}

/**
 * Why the hand-off refused `candidate`'s start. An input the binding maps that names nothing
 * is the binding's own fault: the file that made this start, why, and its fix (`binding`).
 */
function handoffRefusal(candidate: OnBinding, reason: StartRefusalReason, detail: string) {
  return {
    workflow: candidate.binding.launch.workflowName,
    reason,
    ...(reason === 'inputs_unmapped' ? { binding: bindingReport(candidate, detail) } : {}),
  };
}

/**
 * The revision of a trigger file as registered: its binding and its `on`, which holds a
 * run-ended or asks-settled file's input mapping, workflow and outcome. Every receipt
 * records it, and a waiting start whose file's revision is no longer its own follows the
 * file (`waiting-start.ts`).
 */
export function triggerRevision(config: Pick<TriggerConfig, 'binding' | 'on'>): string {
  return createHash('sha256')
    .update(JSON.stringify({ binding: config.binding, on: config.on }))
    .digest('hex');
}

/** `triggerRevision` of the file a binding with `on` was read from. */
export function startRevision(candidate: OnBinding): string {
  return triggerRevision({
    binding: candidate.binding,
    on:
      'runEnded' in candidate
        ? { runEnded: candidate.runEnded }
        : 'runFailed' in candidate
          ? { runFailed: candidate.runFailed }
          : { asksSettled: candidate.asksSettled },
  });
}

/** The `on` form a binding file holds, whichever of the three it is. */
export function onForm(file: OnBinding): RunEndedTrigger | RunFailedTrigger | AsksSettledTrigger {
  if ('runEnded' in file) return file.runEnded;
  return 'runFailed' in file ? file.runFailed : file.asksSettled;
}
