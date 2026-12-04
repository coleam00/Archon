import { CONTINUATION_MODES } from '@archon/workflows/schemas/workflow-run';
import * as codebaseDb from '../db/codebases';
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
import type { RunActor } from './run-authorization';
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

/**
 * Why this start cannot run, or `undefined` when the dispatch should take it. The run route
 * asks before it writes or dispatches anything, so a refusal is the request's response and
 * never a later chat message.
 *
 * A start that adopts or supersedes another run is refused here when the dispatch would
 * refuse it for the conversation's own open runs (`declaredContinuationConflict`).
 *
 * Signature gates are judged only for a start the dispatch judges on the workflow this
 * conversation resolves: a fresh run that adopts nothing, from a checkout that is its own
 * workflow source. Three starts are judged on a definition only the dispatch can reach, so
 * it answers them on the conversation as before: one that adopts a run, whose branch can
 * carry its own workflow; one whose conversation sits in a worktree, which runs the workflow
 * of the canonical repository; and one that continues a paused run, which runs the
 * definition frozen on that run. A start with more than one run it could continue is left
 * to the dispatch too, which lists them.
 *
 * A conversation with no project resolves workflows as the dispatch does for it, and has no
 * run to continue.
 */
export async function workflowStartRefusal(start: WorkflowStart): Promise<string | undefined> {
  const { conversation, workflowName, actor, declaredContinuation } = start;
  const codebase = conversation?.codebase_id
    ? await codebaseDb.getCodebase(conversation.codebase_id)
    : null;
  const scope = conversation && codebase ? { conversation, codebase } : undefined;
  const judgesGates = await judgesGatesHere(declaredContinuation, scope);
  if (!judgesGates && !(declaredContinuation && scope)) return undefined;

  const command = await startWorkflow(
    conversation ?? { codebase_id: null, cwd: null },
    workflowName,
    '',
    false,
    {}
  );
  const request = command.workflow;
  if (request?.kind !== 'start') return judgesGates ? command.message : undefined;

  const runs = scope && (await openRunsAnswer(scope, request, declaredContinuation));
  if (runs) return runs.refusal;
  if (!judgesGates) return undefined;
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

/**
 * What the conversation's open runs of this workflow decide about the start: a refusal for a
 * declared continuation beside them, no refusal when the dispatch continues or lists them
 * itself, or `undefined` when they decide nothing.
 */
async function openRunsAnswer(
  scope: Pick<DispatchScope, 'conversation' | 'codebase'>,
  request: Extract<WorkflowRequest, { kind: 'start' }>,
  declared: ResolvedRunContinuation | undefined
): Promise<{ refusal: string | undefined } | undefined> {
  const read = await readContinuation(scope, request, request.definition);
  const conflict = declared && declaredContinuationConflict(read, declared);
  if (conflict) return { refusal: conflict };
  return dispatchAnswersContinuation(read) ? { refusal: undefined } : undefined;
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
