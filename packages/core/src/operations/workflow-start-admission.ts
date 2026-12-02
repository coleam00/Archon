import * as codebaseDb from '../db/codebases';
import * as sqlIsolation from '../db/isolation-environments';
import { startWorkflow } from '../handlers/command-handler';
import { judgeSignatureGates } from '../orchestrator/dispatch/gates';
import { dispatchAnswersContinuation, readContinuation } from '../orchestrator/dispatch/request';
import type { Conversation } from '../types';
import { resolveWorkflowSourceRoot } from '../utils/workflow-source-root';
import { createWorkflowDeps } from '../workflows/store-adapter';
import type { RunActor } from './run-authorization';
import { resolveWorkflowAdoption, WorkflowAdoptionError } from './workflow-adoption';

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

/**
 * Why this start cannot run, or `undefined` when the dispatch should take it. The run route
 * asks before it writes or dispatches anything, so a refusal is the request's response and
 * never a later chat message.
 *
 * Adoption and fresh starts resolve the target workflow before admission, so a disabled
 * worktree setting refuses the same request here and in dispatch. A start whose conversation
 * sits in a worktree is left to dispatch, which resolves the canonical repository's workflow;
 * a paused continuation likewise keeps the definition frozen on its run. A start with more
 * than one run it could continue is left to the dispatch too, which lists them.
 *
 * A conversation with no project resolves workflows as the dispatch does for it, and has no
 * run to continue.
 */
async function resolveAdoptionRefusal(
  adoptedRunId: string,
  codebase: Awaited<ReturnType<typeof codebaseDb.getCodebase>>,
  worktreeEnabled: boolean | undefined
): Promise<string | undefined> {
  try {
    const { store } = createWorkflowDeps();
    await resolveWorkflowAdoption({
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
      worktreeEnabled,
    });
    return undefined;
  } catch (error) {
    if (error instanceof WorkflowAdoptionError) return error.message;
    throw error;
  }
}

async function resolveAdoptionStartRefusal(
  start: WorkflowStart,
  adoptedRunId: string,
  codebase: Awaited<ReturnType<typeof codebaseDb.getCodebase>>
): Promise<string | undefined> {
  const { conversation } = start;
  if (conversation === null) return resolveAdoptionRefusal(adoptedRunId, codebase, undefined);
  if (codebase) {
    // A worktree conversation resolves the canonical repository's workflow in dispatch.
    // Resolving it here would apply this checkout's worktree.enabled to a different source.
    const sourceRoot = await resolveWorkflowSourceRoot(
      conversation.cwd ?? codebase.default_cwd
    ).catch(() => 'unknown');
    if (sourceRoot !== undefined) return undefined;
  }
  const command = await startWorkflow(conversation, start.workflowName, '', false, {});
  const request = command.workflow;
  if (request?.kind !== 'start') return command.message;
  return resolveAdoptionRefusal(adoptedRunId, codebase, request.definition.worktree?.enabled);
}

export async function workflowStartRefusal(start: WorkflowStart): Promise<string | undefined> {
  const { conversation, workflowName, actor } = start;
  const codebase = conversation?.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  const adoptedRunId = start.adoptRunId;
  if (adoptedRunId !== undefined) return resolveAdoptionStartRefusal(start, adoptedRunId, codebase);
  if (conversation && codebase) {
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
