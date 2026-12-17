import type { IsolationHints } from '@archon/isolation';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as db from '../../db/conversations';
import { toError } from '../../utils/error';
import type { createWorkflowDeps } from '../../workflows/store-adapter';
import { createRunWorktreeSetupExecutor } from '../../workflows/worktree-setup';
import { getLog } from '../agent-log';
import { validateAndResolveIsolation } from './isolation-resolver';
import type { RunEstate } from './launch';
import type { DispatchScope, PreparedAiConfiguration } from './scope';
import { chatWriters } from '../chat-writers';

/** Where a fresh run executes, and what the engine needs to know about that checkout. */
export interface RunCheckout {
  cwd: string;
  cutFromCommit?: string;
  resolvedBaseBranch?: string;
  ownedWorktree?: OwnedWorktree;
  /** The registered environment whose worktree is `cwd`; absent when it runs in place. */
  worktreeEnvId?: string;
}

export interface RunCheckoutInput {
  workflow: ResolvedWorkflow;
  deps: ReturnType<typeof createWorkflowDeps>;
  /** The pre-created run its worktree setup reports to. */
  run: WorkflowRun;
  preparedAiConfiguration: PreparedAiConfiguration;
}

/**
 * The checkout a fresh run executes in. A blocked isolation throws `IsolationBlockedError`
 * after the resolver told the start's conversation why.
 *
 * A workflow with `worktree.enabled: false` runs in
 * the project checkout, with no worktree and no environment row (the declarative `--no-worktree`).
 * Otherwise a thread's run takes the thread's checkout, resolved from its isolation hints, and
 * a worker's run gets a task worktree of its own.
 */
export async function resolveRunCheckout(
  scope: DispatchScope,
  estate: RunEstate,
  input: RunCheckoutInput
): Promise<RunCheckout> {
  const { conversationId, codebase } = scope;
  const { workflow } = input;
  if (workflow.worktree?.enabled === false) {
    getLog().info(
      { workflowName: workflow.name, conversationId, codebaseId: codebase.id },
      'workflow.worktree_disabled_by_policy'
    );
    return { cwd: codebase.default_cwd };
  }
  return resolveNewIsolation(scope, estate, input);
}

async function resolveNewIsolation(
  scope: DispatchScope,
  estate: RunEstate,
  { deps, run, preparedAiConfiguration }: RunCheckoutInput
): Promise<RunCheckout> {
  const { platform, conversationId, codebase, userId } = scope;
  // A thread's checkout is resolved detached, after earlier starts in the thread may have
  // bound one to it and a project switch may have replaced it, so its binding for this
  // start's project is read now rather than when the message arrived.
  const conversation =
    estate.kind === 'thread'
      ? await db.getConversationCheckoutFor(estate.conversation.id, codebase.id)
      : estate.conversation;
  const ownCheckout = estate.kind === 'worker';
  const result = await validateAndResolveIsolation(
    // The resolver short-circuits on `existingEnvId` before hints are read (R7), so the
    // conversation's existing env would win over a worker's checkout of its own. Null it
    // out, the same shape the `stale_cleaned` retry sees.
    ownCheckout ? { ...conversation, isolation_env_id: null } : conversation,
    codebase,
    platform,
    // Its notices, a block's reason among them, go where the start was asked for.
    conversationId,
    ownCheckout ? workerHints(estate) : scope.isolationHints,
    false,
    userId,
    createRunWorktreeSetupExecutor(deps, run, preparedAiConfiguration.config)
  );
  // A worker's record was created for this project, so its binding always applies.
  if (estate.kind === 'worker')
    await chatWriters
      .bindConversationCheckout(estate.conversation.id, codebase.id, { cwd: result.cwd })
      .catch((e: unknown) => {
        getLog().warn(
          { err: toError(e), conversationId: estate.conversationId },
          'orchestrator.run_cwd_persist_failed'
        );
      });
  return result.status === 'new'
    ? {
        cwd: result.cwd,
        cutFromCommit: result.cutFromCommit,
        resolvedBaseBranch: result.resolvedBaseBranch,
        ownedWorktree: result.ownedWorktree,
        worktreeEnvId: result.env.id,
      }
    : {
        cwd: result.cwd,
        resolvedBaseBranch: result.resolvedBaseBranch,
        worktreeEnvId: result.env?.id,
      };
}

/**
 * A worker's run needs a checkout of its own: a worktree an earlier run in the thread holds
 * was cut for that run. Keyed by the worker's conversation, so the reuse lookup never hands
 * back another run's worktree; a task checkout is on its generated branch, which completion
 * removes.
 */
function workerHints(estate: Extract<RunEstate, { kind: 'worker' }>): IsolationHints {
  return { workflowId: estate.conversationId, workflowType: 'task' };
}
