import { GitFailure, toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import { providerRegistry } from '@archon/providers';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { CONTINUATION_MODES } from '@archon/workflows/schemas/workflow-run';
import { loadConfig } from '../config/config-loader';
import * as codebaseDb from '../db/codebases';
import * as sqlIsolation from '../db/isolation-environments';
import { startWorkflow } from '../handlers/command-handler';
import { judgeSignatureGates } from '../orchestrator/dispatch/gates';
import {
  declaredContinuationConflict,
  dispatchAnswersContinuation,
  readContinuation,
} from '../orchestrator/dispatch/request';
import type { DispatchScope } from '../orchestrator/dispatch/scope';
import type { Conversation, WorkflowRequest } from '../types';
import { resolveWorkflowSourceRoot } from '../utils/workflow-source-root';
import { createWorkflowDeps } from '../workflows/store-adapter';
import type { RunActor } from './run-authorization';
import { judgeAdoptionLaneWorkflow } from './adoption-lane-workflow';
import {
  resolveRegisteredWorktree,
  resolveWorkflowAdoption,
  WorkflowAdoptionError,
} from './workflow-adoption';
import type { ResolvedRunContinuation } from './workflow-continuation';

/** One start by workflow name, as the run route receives it. */
export interface WorkflowStart {
  /** The web conversation id, for the gates' log lines. */
  conversationId: string;
  /** The conversation's row; `null` when the dispatch will create it. */
  conversation: Conversation | null;
  workflowName: string;
  inputs: Readonly<Record<string, string>> | undefined;
  /** Set when the start adopts or supersedes another run. */
  declaredContinuation: ResolvedRunContinuation | undefined;
  actor: RunActor;
}

type Codebase = Awaited<ReturnType<typeof codebaseDb.getCodebase>>;

/** The workflows defined at `cwd`, read live as the dispatch's capture of it would read them. */
async function discoverAt(cwd: string): Promise<readonly ResolvedWorkflow[]> {
  // Definition-free workflow commands must not load discovery into their CLI graph.
  const { discoverWorkflowsWithConfig } = await import('@archon/workflows/workflow-discovery');
  const { workflows } = await discoverWorkflowsWithConfig(cwd, loadConfig, providerRegistry);
  return workflows.map(entry => entry.workflow);
}

/**
 * The shared adoption resolver, then the worktree policy judged on the definition the
 * adopted lane executes: the reused worktree's or the adopted branch's own, or for a lane
 * with no source of its own, `workflow` as `startWorkflow` resolved it for the dispatch.
 * A reused worktree is verified as the registered one before anything reads it, and the
 * signature gates judge that same definition, as the dispatch does after capture.
 */
async function adoptionRefusal(
  adoptedRunId: string,
  start: WorkflowStart,
  codebase: Codebase,
  workflow: ResolvedWorkflow
): Promise<string | undefined> {
  try {
    const { store } = createWorkflowDeps();
    const adoption = await resolveWorkflowAdoption({
      deps: {
        getRun: id => store.getWorkflowRun(id),
        getActiveRunByPath: (...args) => store.getActiveWorkflowRunByPath(...args),
        findEnvironmentByPath: (...args) =>
          sqlIsolation.findLatestByCodebaseAndWorkingPath(...args),
      },
      adoptedRunId,
      codebaseId: codebase?.id ?? null,
      codebasePath: codebase?.default_cwd,
      codebaseKind: codebase?.kind ?? null,
    });
    if (adoption.lane.kind === 'reuse-worktree') {
      if (!codebase)
        throw new WorkflowAdoptionError(
          `Cannot adopt run '${adoptedRunId}': the target project is unknown.`
        );
      const environment = await resolveRegisteredWorktree(sqlIsolation, adoption.lane);
      await verifyWorktreeOwnership(
        toWorktreePath(environment.working_path),
        toRepoPath(codebase.default_cwd)
      );
    }
    const laneWorkflow = await judgeAdoptionLaneWorkflow(
      adoption,
      codebase?.default_cwd,
      workflow,
      discoverAt
    );
    const verdict = await judgeSignatureGates(
      {
        conversationId: start.conversationId,
        userId: start.actor.kind === 'user' ? start.actor.userId : undefined,
        options: { inputs: start.inputs },
      },
      laneWorkflow,
      false
    );
    return verdict.ok ? undefined : verdict.reason;
  } catch (error) {
    if (error instanceof WorkflowAdoptionError || error instanceof GitFailure) return error.message;
    throw error;
  }
}

/**
 * Why this start cannot run, or `undefined` when the dispatch should take it. The run route
 * asks before it writes or dispatches anything, so a refusal is the request's response and
 * never a later chat message.
 *
 * A declared adoption or supersede is first refused when the conversation's own open runs
 * make the dispatch refuse it. An adoption is then judged here, wherever its conversation
 * sits: the shared resolver picks the lane, and the worktree policy and signature gates are
 * judged on the definition that lane executes. Other starts get the dispatch's signature
 * gates on the workflow this conversation resolves, with three left to the dispatch: one
 * whose conversation sits in a worktree, one that continues a paused run (which runs the
 * definition frozen on that run), and one with more than one run it could continue, which
 * the dispatch lists.
 *
 * A conversation with no project resolves workflows as the dispatch does for it, and has no
 * run to continue.
 */
export async function workflowStartRefusal(start: WorkflowStart): Promise<string | undefined> {
  const { conversation, workflowName, declaredContinuation } = start;
  const adopts = declaredContinuation?.stamp.mode === CONTINUATION_MODES.adopt;
  const scope = await projectScope(conversation);
  const judgesGates = await judgesGatesHere(declaredContinuation, scope);
  if (!adopts && !judgesGates && !(declaredContinuation && scope)) return undefined;

  const command = await startWorkflow(
    conversation ?? { codebase_id: null, cwd: null },
    workflowName,
    '',
    false,
    {}
  );
  const request = command.workflow;
  if (request?.kind !== 'start') return adopts || judgesGates ? command.message : undefined;
  return judgeStartDefinition(start, scope, request, judgesGates);
}

/** Judge a resolved start on its conversation's runs and the definition its lane executes. */
async function judgeStartDefinition(
  start: WorkflowStart,
  scope: Pick<DispatchScope, 'conversation' | 'codebase'> | undefined,
  request: Extract<WorkflowRequest, { kind: 'start' }>,
  judgesGates: boolean
): Promise<string | undefined> {
  const { declaredContinuation } = start;
  const read = scope ? await readContinuation(scope, request, request.definition) : undefined;
  if (read && dispatchAnswersContinuation(read)) {
    // Match dispatch order: a declaration beside open runs is refused before adoption reads
    // the target's estate. A declaration beside one merely resumable failed run starts fresh.
    if (!declaredContinuation) return undefined;
    const conflict = declaredContinuationConflict(read, declaredContinuation);
    if (conflict) return conflict;
  }
  if (declaredContinuation?.stamp.mode === CONTINUATION_MODES.adopt) {
    return adoptionRefusal(
      declaredContinuation.run.id,
      start,
      scope?.codebase ?? null,
      request.definition
    );
  }
  if (!judgesGates) return undefined;
  const verdict = await judgeSignatureGates(
    {
      conversationId: start.conversationId,
      userId: start.actor.kind === 'user' ? start.actor.userId : undefined,
      options: { inputs: start.inputs },
    },
    request.definition,
    false
  );
  return verdict.ok ? undefined : verdict.reason;
}

/** The conversation with its project, or `undefined` when it has none to read runs in. */
async function projectScope(
  conversation: Conversation | null
): Promise<Pick<DispatchScope, 'conversation' | 'codebase'> | undefined> {
  const codebase = conversation?.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  return conversation && codebase ? { conversation, codebase } : undefined;
}

/** Whether admission judges the signature gates, or leaves them to the dispatch. */
async function judgesGatesHere(
  declared: ResolvedRunContinuation | undefined,
  scope: Pick<DispatchScope, 'conversation' | 'codebase'> | undefined
): Promise<boolean> {
  if (declared?.stamp.mode === CONTINUATION_MODES.adopt) return false;
  return !(scope && (await readsAnotherSource(scope)));
}

/** Whether the dispatch reads this conversation's workflows from another checkout. */
async function readsAnotherSource({
  conversation,
  codebase,
}: Pick<DispatchScope, 'conversation' | 'codebase'>): Promise<boolean> {
  // When git cannot say where this checkout's workflows come from, the dispatch owns that
  // failure too: it re-resolves the conversation's checkout before it reads the source.
  const sourceRoot = await resolveWorkflowSourceRoot(
    conversation.cwd ?? codebase.default_cwd
  ).catch(() => 'unknown');
  return sourceRoot !== undefined;
}
