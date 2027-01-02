/**
 * A run of a workflow that declares `resource:` takes a slot on it before it is claimed,
 * however the run was started. A start waits here for its slot, and at its claim for its item
 * and its checkout (`waitForTurn`). While a hold keeps it, a hand start waits for the hold to go at
 * whichever of the two comes first, and while the run limit is full, for a run to end. One that would
 * begin a new item waits while its resource's items limit is full.
 * A waiting start records what it waits for on its row (`START_WAIT_METADATA_KEY`).
 */
import { tellOperator } from '@archon/paths/operator-warning';
import { createLogger } from '@archon/paths';
import { withLoadRefusal } from './captured-workflow-load';
import { spellRunCommand, type IWorkflowPlatform, type WorkflowDeps } from './deps';
import {
  checkoutInUseMessage,
  formatRunCommand,
  endPausedRunCommands,
  pausedRunActionLines,
} from './checkout-in-use-message';
import { safeSendMessage, sendCriticalMessage } from './platform-messages';
import type { StartBlocker } from './resource-start-store';
import type {
  ResolvedWorkflow,
  WorkflowExecutionResult,
  WorkflowRun,
  WorkflowRunStatus,
} from './schemas';
import {
  ADMISSION_CHECKOUT_GUARD_METADATA_KEY,
  type PreparedWorkflowLaunch,
} from './schemas/resource-start';
import { observesItemMetadata } from './schemas/item-role';
import { describeItemsLimit, itemsLimitOpens } from './schemas/items-limit';
import { describeRunLimit, type RunLimit } from './schemas/run-limit';
import { runStopRequest } from './schemas/run-stop-request';
import { START_WAIT_METADATA_KEY, type StartWait } from './schemas/start-wait';
import { ItemsLimitError, StartHeldError, RunLimitError } from './store/errors';
import { describeHolds, type Hold } from './schemas/hold';
import { requireTerminalStatusWrite, TerminalStatusWriteError } from './terminal-status-write';

let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  return (cachedLog ??= createLogger('workflow.resource-hold'));
}

/** How often a start waiting for its workflow's resource or item asks again. */
const WAIT_POLL_MS = 1000;

/**
 * What holds a waiting start: `waiting` is what the operator reads after "Waiting for", and
 * `wait` what the start records while it waits (`START_WAIT_METADATA_KEY`).
 */
export interface StartHold {
  waiting: string;
  wait: Omit<StartWait, 'since'>;
  log: Record<string, unknown>;
}

/**
 * The hold of a held checkout, also as a sub-run is refused for it: `refusal` is the sentence it
 * is refused with, and `message` what it is told then, when that is more than the refusal.
 */
export interface CheckoutHold extends StartHold {
  refusal: string;
  message?: string;
}

/** One try of a waiting start: what holds it, or that its wait is over. */
export type TurnAttempt = { held: StartHold } | { done: WorkflowExecutionResult | undefined };

/** The hold of a start whose item another run of its workflow holds. */
export function itemHold(itemKey: string, holderRunId: string, workflow: string): StartHold {
  const by = `run ${holderRunId} of workflow '${workflow}'`;
  return {
    waiting: `item '${itemKey}' (held by ${by}). The run starts when that run ends.`,
    wait: { kind: 'item', heldBy: holderRunId },
    log: { itemKey, holderRunId },
  };
}

/**
 * The hold of a start whose checkout run `holderRunId` holds (`decideCheckout`). It waits
 * until that run ends; a sub-run is refused with what can be done about the holder.
 */
export async function checkoutHold(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  workflowRun: WorkflowRun,
  holderRunId: string
): Promise<CheckoutHold> {
  const row = await deps.store.getWorkflowRun(holderRunId);
  const holder = row && (await withLoadRefusal(row));
  const by = `run ${holderRunId}${holder ? ` of workflow '${holder.workflow_name}'` : ''}`;
  const cancel = spellRunCommand(platform, 'cancel', workflowRun.id);
  // A paused holder ends only once it is answered, so the wait says how; one asked to stop ends itself.
  const answer =
    holder?.status === 'paused' && runStopRequest(holder) === undefined
      ? ` That run is paused; to let it continue:\n${pausedRunActionLines(platform, holder)}`
      : ' ';
  return {
    waiting: `this checkout, held by ${by}. The run starts when that run ends.${answer}To stop waiting: \`${cancel}\`.`,
    refusal: `${
      holder
        ? `Workflow already active on this path (${holder.status}): ${holder.workflow_name}, run ${holderRunId}`
        : `This checkout is held by run ${holderRunId}`
    }. Start again once it ends, or stop it: ${
      holder?.status === 'paused'
        ? endPausedRunCommands(platform, holderRunId)
        : `\`${spellRunCommand(platform, holder?.status === 'running' ? 'cancel' : 'abandon', holderRunId)}\``
    }`,
    ...(holder ? { message: checkoutInUseMessage(platform, holder) } : {}),
    wait: { kind: 'checkout', heldBy: holderRunId },
    log: { holderRunId },
  };
}

/** The hold of a start that holds (`keepingHolds`) keep from admission. */
export function heldByHolds(holds: readonly Hold[]): StartHold {
  const by = describeHolds(holds);
  return {
    waiting: `${by}. The run starts when ${holds.length === 1 ? 'it is' : 'they are'} withdrawn${holds.some(hold => hold.until !== null) ? ', or what it waits for has happened' : ''}.`,
    // Stored on the run row: a start only the install hold keeps records what older binaries read.
    wait: { kind: holds.every(hold => hold.target.scope === 'install') ? 'install_hold' : 'hold' },
    log: { holdIds: holds.map(hold => hold.id) },
  };
}

/** The hold of a start that the install's full run limit keeps from admission. */
export function runLimitHold(runLimit: RunLimit): StartHold {
  const at = describeRunLimit(runLimit);
  return {
    waiting: `the run limit (${at}). The run starts when a run ends.`,
    wait: { kind: 'run_limit' },
    log: { runLimit: runLimit.limit, liveRuns: runLimit.live },
  };
}

/** The hold of a start that would begin one item more than the items limit of `resource` allows. */
function itemsLimitHold({ itemsLimit, resource }: ItemsLimitError): StartHold {
  return {
    waiting: `${describeItemsLimit(itemsLimit, resource)}. The run starts ${itemsLimitOpens(itemsLimit)}.`,
    wait: { kind: 'items_limit', itemsLimit },
    log: { resource, ...itemsLimit },
  };
}

/**
 * Try `attempt` until its wait is over. Each time what holds it changes, the start says what
 * it waits behind and records it on its row.
 */
export async function waitForTurn(input: {
  deps: WorkflowDeps;
  platform: IWorkflowPlatform;
  conversationId: string;
  workflowRun: WorkflowRun;
  attempt: () => Promise<TurnAttempt>;
}): Promise<WorkflowExecutionResult | undefined> {
  const { deps, platform, conversationId, workflowRun } = input;
  let announced: string | undefined;
  for (;;) {
    const tried = await input.attempt();
    if ('done' in tried) return tried.done;
    const { held } = tried;
    if (announced !== held.waiting) {
      announced = held.waiting;
      getLog().info({ workflowRunId: workflowRun.id, ...held.log }, 'workflow.start_wait');
      await recordStartWait(deps, workflowRun.id, held.wait);
      await safeSendMessage(platform, conversationId, `⏳ Waiting for ${held.waiting}`);
    }
    await Bun.sleep(WAIT_POLL_MS);
  }
}

/**
 * Record on the pending row what the start now waits for. A failed write leaves the reason
 * unrecorded and is logged: the wait itself, and the message the start sent, go on.
 */
async function recordStartWait(
  deps: WorkflowDeps,
  runId: string,
  wait: StartHold['wait']
): Promise<void> {
  const startWait: StartWait = { ...wait, since: new Date().toISOString() };
  try {
    await deps.store.updateWorkflowRunMetadataIfPending(runId, {
      [START_WAIT_METADATA_KEY]: startWait,
    });
  } catch (error) {
    getLog().warn({ err: error as Error, workflowRunId: runId }, 'workflow.start_wait_unrecorded');
    tellOperator(
      `That run ${runId} waits to start could not be recorded: ${(error as Error).message}`
    );
  }
}

/** The hold behind `blocker`, for the reason admission gave (`StartBlocker`). */
async function resourceHold(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  workflowRun: WorkflowRun,
  resource: string,
  blocker: StartBlocker
): Promise<StartHold> {
  if (blocker.holds === 'item' && workflowRun.item_id !== null) {
    const item = await deps.store.getItem(workflowRun.item_id);
    return itemHold(item?.key ?? workflowRun.item_id, blocker.id, workflowRun.workflow_name);
  }
  if (blocker.holds === 'checkout') return checkoutHold(deps, platform, workflowRun, blocker.id);
  const held = `${blocker.kind === 'run' ? 'held by run' : 'behind queued start'} ${blocker.id}`;
  return {
    waiting: `resource '${resource}' (${held}). The run starts when a slot frees.`,
    wait: { kind: 'resource', ...(blocker.kind === 'run' ? { heldBy: blocker.id } : {}) },
    log: { resource, blocker },
  };
}

/**
 * Refuse a start before its claim: cancel its pending row, recording the reason and the run that
 * held it, then say why (`message`, else the `error`). Cancel first, then tell: until the cancel
 * commits the row can still be claimed, so "not started" is sent only once it is true. A row that
 * left pending first belongs to whoever moved it, so nothing is sent. A cancel that fails leaves
 * the row unconfirmed; the conversation is told the refusal was not recorded, and the marker
 * propagates so no caller makes a compensating write on it.
 */
export async function refuseStart(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  workflowRun: WorkflowRun,
  error: string,
  heldBy?: string,
  message = `❌ **Workflow not started**: ${error}`
): Promise<WorkflowExecutionResult> {
  const runId = workflowRun.id;
  let cancelled: boolean;
  try {
    ({ cancelled } = await requireTerminalStatusWrite(
      deps.store.cancelWorkflowRun(
        runId,
        {
          cancel_reason: 'precondition_failed',
          reason: error,
          ...(heldBy === undefined ? {} : { held_by_run_id: heldBy }),
        },
        { pendingOnly: true }
      ),
      { workflowRunId: runId, site: 'workflow.start_refused', failure: new Error(error) }
    ));
  } catch (writeError) {
    if (writeError instanceof TerminalStatusWriteError)
      await sendCriticalMessage(
        platform,
        conversationId,
        // The refusal goes on its own line: its text ends in its own punctuation.
        `❌ **Workflow refusal not recorded**: cancelling run ${runId} failed (${reasonOf(writeError.cause)}), so it may still be pending and another process could start it.\n` +
          `Refused because: ${error}\n` +
          `• Inspect it: \`${formatRunCommand(platform, 'get', runId)}\`\n` +
          `• Discard it: \`${spellRunCommand(platform, 'abandon', runId)}\``
      );
    throw writeError;
  }
  if (!cancelled) {
    getLog().warn({ workflowRunId: runId }, 'workflow.start_refusal_lost');
    return { success: false, workflowRunId: runId, error: 'Workflow run is no longer pending' };
  }
  await sendCriticalMessage(platform, conversationId, message);
  return { success: false, workflowRunId: runId, error };
}

/**
 * Send `message` and leave run `runId` as it is; its result is `error`. For a start whose
 * state this process cannot confirm: a claim or admission that may have committed, or a row
 * it cannot read. A terminal write here would guess at ownership, so whoever inspects the run
 * resolves it.
 */
export async function leaveStartUnresolved(
  platform: IWorkflowPlatform,
  conversationId: string,
  runId: string,
  { error, message }: { error: string; message: string }
): Promise<WorkflowExecutionResult> {
  await sendCriticalMessage(platform, conversationId, message);
  return { success: false, workflowRunId: runId, error };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether an ancestor of this sub-run holds a slot on `resource`. The sub-run then runs
 * inside that slot: taking a second one would deadlock at capacity 1.
 */
async function ancestorHoldsResource(
  deps: WorkflowDeps,
  workflowRun: WorkflowRun,
  resource: string
): Promise<boolean> {
  if (!workflowRun.parent_run_id) return false;
  for (const ancestor of await deps.store.getRunAncestry(workflowRun.id)) {
    const request = await deps.store.getResourceStartRequest(ancestor.id);
    if (request?.status === 'admitted' && request.resource === resource) return true;
  }
  return false;
}

/**
 * Take a slot on the workflow's `resource:` before the run is claimed, waiting while the
 * resource is full. A run a binding admitted already holds its workflow's resource, so it takes
 * no second slot.
 */
export async function holdWorkflowResource(
  deps: WorkflowDeps,
  platform: IWorkflowPlatform,
  conversationId: string,
  cwd: string,
  workflow: ResolvedWorkflow,
  workflowRun: WorkflowRun
): Promise<WorkflowExecutionResult | undefined> {
  if (workflow.resource === undefined) return undefined;
  const { name: resource, capacity } = workflow.resource;
  const refuse = (error: string): Promise<WorkflowExecutionResult> =>
    refuseStart(deps, platform, conversationId, workflowRun, error);
  try {
    if (await ancestorHoldsResource(deps, workflowRun, resource)) return undefined;
  } catch (error) {
    // Nothing is admitted for this start yet, so refusing it (a pending-only cancel) is safe.
    getLog().error(
      { err: error, workflowRunId: workflowRun.id, resource },
      'workflow.resource_ancestry_read_failed'
    );
    return refuse(
      `Could not check whether an ancestor of run ${workflowRun.id} holds resource '${resource}': ${reasonOf(error)}. Start it again once the run store is reachable.`
    );
  }
  if (!workflowRun.codebase_id) {
    return refuse(
      `Workflow '${workflow.name}' holds resource '${resource}', and a run takes a slot only in a registered project.`
    );
  }
  const launch: PreparedWorkflowLaunch = {
    version: 2,
    run: {
      id: workflowRun.id,
      workflow_name: workflow.name,
      codebase_id: workflowRun.codebase_id,
      user_message: '',
      metadata: {
        [ADMISSION_CHECKOUT_GUARD_METADATA_KEY]: workflow.mutates_checkout !== false,
        ...observesItemMetadata(workflow),
      },
      working_path: cwd,
    },
    execution: { cwd, conversationId, isolation: { kind: 'in-place' } },
  };
  // Once held, a try while the slot is certainly still full keeps the last hold on a read,
  // so a waiting start takes no write lock until a slot could be free. The first try always
  // goes to admission: the announcement names its exact blocker.
  // The read fails like admission does, so a failure still ends the wait the same way.
  let lastHeld: StartHold | undefined;
  return waitForTurn({
    deps,
    platform,
    conversationId,
    workflowRun,
    attempt: async () => {
      try {
        const runId = workflowRun.id;
        if (lastHeld && (await deps.store.pendingRunSlotFull({ resource, capacity, runId })))
          return { held: lastHeld };
        const blocker = await deps.store.admitPendingRun({ resource, capacity, launch });
        if (!blocker) return { done: undefined };
        lastHeld = await resourceHold(deps, platform, workflowRun, resource, blocker);
      } catch (error) {
        if (error instanceof StartHeldError) lastHeld = heldByHolds(error.holds);
        else if (error instanceof RunLimitError) lastHeld = runLimitHold(error.runLimit);
        else if (error instanceof ItemsLimitError) lastHeld = itemsLimitHold(error);
        else {
          const ended = { platform, conversationId, workflowRun, resource, error, refuse };
          return { done: await endResourceWait(deps, ended) };
        }
      }
      return { held: lastHeld };
    },
  });
}

/**
 * Admission threw while the start waited. A run that is no longer pending was stopped by
 * someone else (an operator's cancel), so the wait ends quietly; a run still pending is
 * refused, so the row does not outlive this process. When its status cannot be read, the
 * start is left unresolved with both failures named.
 */
async function endResourceWait(
  deps: WorkflowDeps,
  ended: {
    platform: IWorkflowPlatform;
    conversationId: string;
    workflowRun: WorkflowRun;
    resource: string;
    error: unknown;
    refuse: (error: string) => Promise<WorkflowExecutionResult>;
  }
): Promise<WorkflowExecutionResult> {
  const { platform, conversationId, workflowRun, resource, error } = ended;
  const runId = workflowRun.id;
  let status: WorkflowRunStatus | null;
  try {
    status = await deps.store.getWorkflowRunStatus(runId);
  } catch (readError) {
    // The logger serializes an Error only under `err`, so each failure gets its own line.
    getLog().error(
      { err: error, workflowRunId: runId, resource },
      'workflow.resource_admission_failed'
    );
    getLog().error(
      { err: readError, workflowRunId: runId, resource },
      'workflow.resource_admission_status_read_failed'
    );
    // Admission may have committed, or an operator may have cancelled: write nothing.
    return leaveStartUnresolved(platform, conversationId, runId, {
      error: `Resource '${resource}' admission failed (${reasonOf(error)}), and run ${runId}'s status could not be read (${reasonOf(readError)}); inspect the run before retrying`,
      message: `Unable to confirm the state of workflow run '${runId}': resource '${resource}' admission failed (${reasonOf(error)}), and reading the run failed (${reasonOf(readError)}). Please inspect the run before retrying.`,
    });
  }
  if (status !== 'pending') {
    return {
      success: false,
      workflowRunId: runId,
      error: `Run stopped while waiting for resource '${resource}' (${status ?? 'missing'}).`,
    };
  }
  getLog().error(
    { err: error, workflowRunId: runId, resource },
    'workflow.resource_admission_failed'
  );
  return ended.refuse(`Resource '${resource}' admission failed: ${reasonOf(error)}`);
}
