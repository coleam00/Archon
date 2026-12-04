import { GitFailure, toRepoPath, toWorktreePath, verifyWorktreeOwnership } from '@archon/git';
import { providerRegistry } from '@archon/providers';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import { loadConfig } from '../config/config-loader';
import * as codebaseDb from '../db/codebases';
import * as sqlIsolation from '../db/isolation-environments';
import { startWorkflow } from '../handlers/command-handler';
import { judgeSignatureGates } from '../orchestrator/dispatch/gates';
import { dispatchAnswersContinuation, readContinuation } from '../orchestrator/dispatch/request';
import type { Conversation } from '../types';
import { resolveWorkflowSourceRoot } from '../utils/workflow-source-root';
import { createWorkflowDeps } from '../workflows/store-adapter';
import type { RunActor } from './run-authorization';
import { judgeAdoptionLaneWorkflow } from './adoption-lane-workflow';
import {
  resolveRegisteredWorktree,
  resolveWorkflowAdoption,
  WorkflowAdoptionError,
} from './workflow-adoption';

/** One start by workflow name, as the run route receives it. */
export interface WorkflowStart {
  /** The web conversation id, for the gates' log lines. */
  conversationId: string;
  /** The conversation's row; `null` when the dispatch will create it. */
  conversation: Conversation | null;
  workflowName: string;
  inputs: Readonly<Record<string, string>> | undefined;
  /** Set when the start adopts another run's estate. */
  adoptRunId: string | undefined;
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
 * A start that adopts a run is always judged here, wherever its conversation sits: the
 * shared adoption resolver picks the lane, and the worktree policy is judged on the
 * definition that lane executes, as the dispatch judges it. Other starts get the dispatch's own
 * signature gates on the workflow this conversation resolves, with three left to the
 * dispatch: one whose conversation sits in a worktree, one that continues a paused run
 * (which runs the definition frozen on that run), and one with more than one run it could
 * continue, which the dispatch lists.
 *
 * A conversation with no project resolves workflows as the dispatch does for it, and has no
 * run to continue.
 */
export async function workflowStartRefusal(start: WorkflowStart): Promise<string | undefined> {
  const { conversation, workflowName, actor } = start;
  const codebase = conversation?.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  if (start.adoptRunId === undefined && conversation && codebase) {
    // When git cannot say where this checkout's workflows come from, the dispatch owns that
    // failure too: it re-resolves the conversation's checkout before it reads the source.
    const sourceRoot = await resolveWorkflowSourceRoot(
      conversation.cwd ?? codebase.default_cwd
    ).catch(() => 'unknown');
    if (sourceRoot !== undefined) return undefined;
  }

  const command = await startWorkflow(
    conversation ?? { codebase_id: null, cwd: null },
    workflowName,
    '',
    false,
    {}
  );
  const request = command.workflow;
  if (request?.kind !== 'start') return command.message;
  if (start.adoptRunId !== undefined) {
    return adoptionRefusal(start.adoptRunId, start, codebase, request.definition);
  }

  if (conversation && codebase) {
    const read = await readContinuation({ conversation, codebase }, request, request.definition);
    if (dispatchAnswersContinuation(read)) return undefined;
  }
  const verdict = await judgeSignatureGates(
    {
      conversationId: start.conversationId,
      userId: actor.kind === 'user' ? actor.userId : undefined,
      options: { inputs: start.inputs },
    },
    request.definition,
    false
  );
  return verdict.ok ? undefined : verdict.reason;
}
