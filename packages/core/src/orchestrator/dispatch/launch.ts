// A fresh run from a conversation: publish it, announce it, then leave it to prepare its
// checkout and settle detached (`detached-run.ts`), so the conversation is free while it
// works. Its phases, in order: estate, live owner, pre-created run, retained source,
// announcement, detach; then, detached, checkout and execution. The dispatch prepared
// everything else once (`owned-dispatch.ts`, `source.ts`).
import { spellWorkflowCommand } from '@archon/workflows/deps';
import type { JsonValue } from '@archon/workflows/output-ref';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import { WORKFLOW_RUN_CONFIG_METADATA_KEY } from '@archon/workflows/run-config';
import { RUN_AI_CONFIGURATION_METADATA_KEY } from '@archon/workflows/run-ai-configuration';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import { START_WAIT_METADATA_KEY, type StartWait } from '@archon/workflows/schemas/start-wait';
import type { ResolvedWorkflow, WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import {
  CONTINUATION_METADATA_KEY,
  runInputsMetadata,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import {
  TerminalStatusWriteError,
  requireTerminalStatusWrite,
} from '@archon/workflows/terminal-status-write';
import * as db from '../../db/conversations';
import { startRunLiveOwner } from '../../services/run-live-owner';
import type { ProjectSelection } from '../../schemas/conversation';
import type { Conversation, IPlatformAdapter } from '../../types';
import { consoleRunUrl } from '../../utils/console-url';
import { toError } from '../../utils/error';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { recordSetupRunSource, retainSetupRunSource } from '../../workflows/worktree-setup';
import { getLog } from '../agent-log';
import { runDetached } from './detached-run';
import { resolveRunCheckout, type RunCheckout } from './isolation';
import type { DispatchLanding } from './landing';
import type {
  AdoptedEnvironment,
  AdoptionLane,
  CapturedSource,
  DispatchScope,
  PreparedAiConfiguration,
} from './scope';

type WorkflowDeps = ReturnType<typeof createWorkflowDeps>;

/**
 * Where a run lives: the conversation the engine reports to, and whether its checkout is the
 * thread's or a worktree of its own. A platform that shows worker conversations
 * (`prepareBackgroundConversation`, today only the web) gives each run a hidden worker
 * conversation; on every other platform the run lives in the thread that started it.
 * `selection` is the conversation's project selection the run's checkout binding holds under.
 */
export type RunEstate =
  | {
      kind: 'worker';
      conversationId: string;
      conversation: Conversation;
      selection: ProjectSelection;
      prepareConversation: NonNullable<IPlatformAdapter['prepareBackgroundConversation']>;
    }
  | {
      kind: 'thread';
      conversationId: string;
      conversation: Conversation;
      selection: ProjectSelection;
    };

/** Everything the dispatch prepared for a fresh run. */
export interface RunLaunch {
  workflow: ResolvedWorkflow;
  captured: CapturedSource;
  adoptedEnvironment: AdoptedEnvironment | undefined;
  adoptionLane: AdoptionLane | undefined;
  preparedAiConfiguration: PreparedAiConfiguration;
  /** The caller's inputs, with those naming the repository the forge check judged. */
  inputs: Readonly<Record<string, JsonValue>> | undefined;
  /** A fresh run's landing branch and the identity that fetches it. */
  landing: DispatchLanding | undefined;
  /** The thread's project selection the start attached, in its request turn. */
  selection: ProjectSelection;
}

/**
 * Publish a fresh run and return once it is announced; it settles detached. A failure before
 * then fails the published run and is rethrown.
 */
export async function launchRun(scope: DispatchScope, launch: RunLaunch): Promise<void> {
  const deps = createWorkflowDeps();
  const estate = await resolveRunEstate(scope, launch.selection);
  const runId = launch.captured.preparedSource.runId;

  // Hold the live owner before publishing the pending run: a restart then finds a run no
  // live process owns, never a run nobody can tell is live.
  const liveOwner = await startRunLiveOwner(runId);
  const closeOwner = (): Promise<void> => liveOwner.close();

  // Provisioning events need a durable run before the checkout can be prepared.
  let run: WorkflowRun;
  try {
    run = await preCreateRun(deps, scope, estate, launch);
  } catch (error) {
    getLog().error(
      { err: toError(error), workflowName: launch.workflow.name },
      'pre_create_workflow_run_failed'
    );
    await closeOwner();
    throw error;
  }
  scope.options?.reportLaunch?.({ started: true, runId: run.id });

  let detached = false;
  try {
    const preparedSource = await retainSetupRunSource(
      deps,
      run,
      launch.captured.preparedSource,
      scope.owner,
      scope.codebase.default_cwd,
      scope.codebase.id
    );
    await announceRun(scope, estate, launch.workflow, run.id);

    // The checkout is prepared detached: a worktree's setup commands can take minutes, and
    // the conversation must not wait for them.
    const settled = runDetached({
      platform: scope.platform,
      conversationId: scope.conversationId,
      estate,
      workflowName: launch.workflow.name,
      runId: run.id,
      settle: () => provisionAndSubmit(deps, scope, estate, launch, run, preparedSource),
      closeOwner,
    });
    detached = true;
    scope.options?.onRunDetached?.({ kind: 'started', runId: run.id, settled });
  } catch (error) {
    await failLaunch(deps, run, error);
    throw error;
  } finally {
    if (!detached) await closeOwner();
  }
}

/** Fail a published run whose launch failed before the engine took it. */
async function failLaunch(deps: WorkflowDeps, run: WorkflowRun, error: unknown): Promise<void> {
  // A terminal write that already failed is not retried with a second one.
  if (error instanceof TerminalStatusWriteError) return;
  await requireTerminalStatusWrite(
    deps.store.failWorkflowRun(run.id, toError(error).message, { exitReason: 'launch_failed' }),
    { workflowRunId: run.id, site: 'launch.preparation_failed' }
  );
}

/** The last start to queue for each thread's checkout, by the thread's conversation id. */
const threadCheckoutTurns = new Map<string, { runId: string; turn: Promise<void> }>();

/**
 * Run `start` once the thread's earlier starts have taken their checkout; `undefined` when the
 * run was withdrawn while it waited for its turn. A thread's runs share its checkout, and its
 * first start creates it detached: a second start resolving it meanwhile would find a worktree
 * still under setup, which the provider refuses to adopt. The turn passes on only when the run
 * is admitted (`start` calls `admitted`) or ends: released when its checkout is merely ready,
 * the next start could claim the checkout first and overtake the run that prepared it. After
 * that, run admission makes the next start wait for its holder. A worker's checkout is its
 * own, so it takes no turn.
 *
 * A start that queues records the wait on its row, as admission does (`start_wait`), so the
 * thread is told and cancel withdraws it as it withdraws any waiting start. Its turn then
 * starts only a run that is still pending.
 */
async function inThreadCheckoutTurn<T>(
  deps: WorkflowDeps,
  scope: DispatchScope,
  estate: RunEstate,
  run: WorkflowRun,
  start: (admitted: () => void) => Promise<T>
): Promise<T | undefined> {
  if (estate.kind !== 'thread') return start(() => undefined);
  const key = estate.conversation.id;
  const earlier = threadCheckoutTurns.get(key);
  let resolveTurn = (): void => undefined;
  const turn = new Promise<void>(resolve => {
    resolveTurn = resolve;
  });
  threadCheckoutTurns.set(key, { runId: run.id, turn });
  // Idempotent: called at admission, and again when the start ends.
  const release = (): void => {
    resolveTurn();
    if (threadCheckoutTurns.get(key)?.turn === turn) threadCheckoutTurns.delete(key);
  };
  try {
    if (earlier) {
      await waitForCheckoutTurn(deps, scope, run, earlier.runId);
      await earlier.turn;
      if ((await deps.store.getWorkflowRunStatus(run.id)) !== 'pending') return undefined;
    }
    return await start(release);
  } finally {
    release();
  }
}

/** Record and announce that `run` waits for `preparingRunId` to prepare the thread's checkout. */
async function waitForCheckoutTurn(
  deps: WorkflowDeps,
  { platform, conversationId }: DispatchScope,
  run: WorkflowRun,
  preparingRunId: string
): Promise<void> {
  const wait: StartWait = {
    kind: 'checkout',
    heldBy: preparingRunId,
    since: new Date().toISOString(),
  };
  // As admission's waits: an unrecorded wait or an unsent notice is logged, and the wait goes on.
  await deps.store
    .updateWorkflowRunMetadataIfPending(run.id, { [START_WAIT_METADATA_KEY]: wait })
    .catch((error: unknown) => {
      getLog().warn(
        { err: toError(error), workflowRunId: run.id },
        'workflow.start_wait_unrecorded'
      );
    });
  await platform
    .sendMessage(
      conversationId,
      `⏳ Waiting for this checkout, being prepared by run ${preparingRunId}.`
    )
    .catch((error: unknown) => {
      getLog().warn({ err: toError(error), workflowRunId: run.id }, 'workflow.start_wait_unsent');
    });
}

/**
 * Prepare the run's checkout, then hand the run to the engine. A checkout that cannot be
 * prepared, a blocked one included, fails the run before it executes; the detached half
 * reports the failure. A run withdrawn while it waited for its turn ends without either.
 */
async function provisionAndSubmit(
  deps: WorkflowDeps,
  scope: DispatchScope,
  estate: RunEstate,
  launch: RunLaunch,
  run: WorkflowRun,
  retainedSource: CapturedSource['preparedSource']
): Promise<WorkflowExecutionResult> {
  // Once submitted, the engine owns the run's failure.
  let submitted = false;
  try {
    const result = await inThreadCheckoutTurn(deps, scope, estate, run, async admitted => {
      const checkout = await resolveRunCheckout(scope, estate, { ...launch, deps, run });
      let preparedSource = retainedSource;
      if (launch.adoptionLane?.kind === 'checkout-branch') {
        preparedSource = { ...preparedSource, origin: checkout.cwd };
        await recordSetupRunSource(deps, run, preparedSource);
      }
      submitted = true;
      return submitRun(
        new InProcessWorkflowEngine(deps),
        scope,
        estate,
        launch,
        run,
        preparedSource,
        checkout,
        admitted
      );
    });
    return (
      result ?? {
        success: false,
        workflowRunId: run.id,
        error: 'Workflow run is no longer pending',
      }
    );
  } catch (error) {
    if (!submitted) await failLaunch(deps, run, error);
    throw error;
  }
}

async function resolveRunEstate(
  scope: DispatchScope,
  selection: ProjectSelection
): Promise<RunEstate> {
  const { platform, conversationId, conversation } = scope;
  if (!platform.prepareBackgroundConversation)
    return { kind: 'thread', conversationId, conversation, selection };
  const prepare = platform.prepareBackgroundConversation.bind(platform);
  const workerConversationId = `${platform.getPlatformType()}-worker-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
  // The worker carries the parent's attribution, so "my runs" queries find it.
  const worker = await db.getOrCreateConversation(
    platform.getPlatformType(),
    workerConversationId,
    scope.codebase.id,
    undefined,
    scope.userId
  );
  // The worker's own record: its project, its checkout until the run's is bound, and hidden.
  const workerSelection = await db.selectConversationProject(
    worker.id,
    scope.codebase.id,
    'keep-same-project'
  );
  await db.bindConversationCheckout(worker.id, workerSelection, {
    cwd: scope.codebase.default_cwd,
  });
  await db.updateConversation(worker.id, { hidden: true });
  return {
    kind: 'worker',
    conversationId: workerConversationId,
    conversation: worker,
    selection: workerSelection,
    prepareConversation: prepare,
  };
}

function preCreateRun(
  deps: WorkflowDeps,
  { conversation, codebase, userId, userMessage, declaredContinuation }: DispatchScope,
  estate: RunEstate,
  { workflow, captured, preparedAiConfiguration, inputs }: RunLaunch
): Promise<WorkflowRun> {
  return deps.store.createWorkflowRun({
    // The id its already-written source capture is filed under.
    id: captured.preparedSource.runId,
    workflow_name: workflow.name,
    origin: {
      conversationId: estate.conversation.id,
      parentConversationId: conversation.id,
      userId,
    },
    codebase_id: codebase.id,
    user_message: userMessage,
    metadata: {
      [RUN_AI_CONFIGURATION_METADATA_KEY]: preparedAiConfiguration.aiConfigurationSnapshot,
      ...(preparedAiConfiguration.runConfigMetadata
        ? { [WORKFLOW_RUN_CONFIG_METADATA_KEY]: preparedAiConfiguration.runConfigMetadata }
        : {}),
      // Stamped here because the executor writes inputs only on a row it creates itself.
      ...(inputs && Object.keys(inputs).length > 0 ? runInputsMetadata({ ...inputs }) : {}),
      ...(declaredContinuation ? { [CONTINUATION_METADATA_KEY]: declaredContinuation.stamp } : {}),
      ...observesItemMetadata(workflow),
    },
    ...(declaredContinuation ? { adopted_from_run_id: declaredContinuation.run.id } : {}),
  });
}

/**
 * Tell the conversation the run started: its id, its console link (or that the install has
 * no public URL to link), and how to cancel it. A worker's notice also names the worker conversation,
 * which the web renders as a link to it.
 */
async function announceRun(
  { platform, conversationId }: DispatchScope,
  estate: RunEstate,
  workflow: ResolvedWorkflow,
  runId: string
): Promise<void> {
  const url = consoleRunUrl(runId);
  const text = [
    `🚀 Started **${workflow.name}**, run \`${runId}\`.`,
    // The link is part of the notice; an install that has not said where its console is
    // public says so instead of guessing an address.
    url ? `View it: ${url}` : 'No console link: set ARCHON_PUBLIC_URL to link runs here.',
    `Cancel it: \`${spellWorkflowCommand(platform, `cancel ${runId}`)}\``,
  ].join('\n');
  if (estate.kind === 'thread') {
    await platform.sendMessage(conversationId, text, {
      category: 'workflow_dispatch_status',
      segment: 'new',
    });
    return;
  }
  const workflowDispatch = {
    workerConversationId: estate.conversationId,
    workflowName: workflow.name,
  };
  await platform.sendMessage(conversationId, text, {
    category: 'workflow_dispatch_status',
    segment: 'new',
    workflowDispatch,
  });
  await platform.sendStructuredEvent?.(conversationId, {
    type: 'workflow_dispatch',
    ...workflowDispatch,
  });
}

function submitRun(
  engine: InProcessWorkflowEngine,
  scope: DispatchScope,
  estate: RunEstate,
  { workflow, preparedAiConfiguration, inputs, landing }: RunLaunch,
  run: WorkflowRun,
  preparedSource: CapturedSource['preparedSource'],
  checkout: RunCheckout,
  onExecutionClaimed: () => void
): ReturnType<InProcessWorkflowEngine['submit']> {
  const { declaredContinuation, options } = scope;
  return engine.submit({
    platform: scope.platform,
    conversationId: estate.conversationId,
    cwd: checkout.cwd,
    workflow,
    userMessage: scope.userMessage,
    origin: {
      conversationId: estate.conversation.id,
      parentConversationId: scope.conversation.id,
      userId: scope.userId,
    },
    options: {
      codebaseId: scope.codebase.id,
      preCreatedRun: run,
      onExecutionClaimed,
      source: scope.source,
      parseWarnings: scope.parseWarnings,
      baseBranch: scope.codebaseBaseBranch,
      resolveChildIsolation: scope.resolveChildIsolation,
      preparedSource,
      preparedAiConfiguration,
      ...(checkout.cutFromCommit !== undefined ? { cutFromCommit: checkout.cutFromCommit } : {}),
      resolvedBaseBranch: checkout.resolvedBaseBranch,
      ...(landing ? { baseOverride: landing.branch } : {}),
      ownedWorktree: checkout.ownedWorktree,
      worktreeEnvId: checkout.worktreeEnvId,
      inputs,
      ...(declaredContinuation
        ? {
            adoptedFromRunId: declaredContinuation.run.id,
            continuationMode: declaredContinuation.stamp.mode,
          }
        : {}),
      ...(options?.modelOverrides
        ? { modelOverrideLayer: { kind: 'raw' as const, overrides: options.modelOverrides } }
        : {}),
      ...(options?.runConfig ? { runConfig: options.runConfig } : {}),
    },
  });
}
