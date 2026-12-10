import { randomUUID } from 'node:crypto';
import { readWorktreeBaseBranch, type IsolationHints } from '@archon/isolation';
import { toBranchName } from '@archon/git';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as db from '../../db/conversations';
import { ConversationNotFoundError, type Conversation } from '../../types';
import { toError } from '../../utils/error';
import type { createWorkflowDeps } from '../../workflows/store-adapter';
import { createRunWorktreeSetupExecutor } from '../../workflows/worktree-setup';
import { getLog } from '../agent-log';
import { validateAndResolveIsolation } from './isolation-resolver';
import type { DispatchLanding } from './landing';
import type { RunEstate } from './launch';
import type {
  AdoptedEnvironment,
  AdoptionLane,
  DispatchScope,
  PreparedAiConfiguration,
} from './scope';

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
  adoptedEnvironment: AdoptedEnvironment | undefined;
  adoptionLane: AdoptionLane | undefined;
  deps: ReturnType<typeof createWorkflowDeps>;
  /** The pre-created run its worktree setup reports to. */
  run: WorkflowRun;
  preparedAiConfiguration: PreparedAiConfiguration;
  /** A new worktree's cut-from and the identity that fetches it. */
  landing: DispatchLanding | undefined;
}

/**
 * The checkout a fresh run executes in. A blocked isolation throws `IsolationBlockedError`
 * after the resolver told the start's conversation why.
 *
 * An adopted worktree is inherited as-is. A workflow with `worktree.enabled: false` runs in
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
  const { workflow, adoptedEnvironment } = input;
  if (adoptedEnvironment)
    return {
      cwd: await inheritAdoptedWorktree(scope, estate, adoptedEnvironment),
      worktreeEnvId: adoptedEnvironment.id,
      resolvedBaseBranch: readWorktreeBaseBranch(adoptedEnvironment.metadata),
    };
  if (workflow.worktree?.enabled === false) {
    getLog().info(
      { workflowName: workflow.name, conversationId, codebaseId: codebase.id },
      'workflow.worktree_disabled_by_policy'
    );
    return { cwd: codebase.default_cwd };
  }
  return resolveNewIsolation(scope, estate, input);
}

/**
 * Adoption lane: the adopted run's worktree survives, so the run inherits it dirty-as-is
 * instead of cutting a fresh one. Linking the environment to the run's conversation keeps
 * isolation hygiene (list, cleanup, complete) pointed at this checkout.
 */
async function inheritAdoptedWorktree(
  { platform, conversationId }: DispatchScope,
  estate: RunEstate,
  adoptedEnvironment: AdoptedEnvironment
): Promise<string> {
  const cwd = adoptedEnvironment.working_path;
  await db
    .updateConversation(estate.conversation.id, { cwd, isolation_env_id: adoptedEnvironment.id })
    .catch((e: unknown) => {
      getLog().warn(
        { err: toError(e), conversationId: estate.conversationId },
        'orchestrator.run_cwd_persist_failed'
      );
    });
  await platform
    .sendMessage(
      conversationId,
      `Adopting prior run — reusing its worktree at ${cwd} (dirty state inherited as-is).`,
      { category: 'workflow_dispatch_status', segment: 'new' }
    )
    .catch(e => {
      getLog().warn({ err: toError(e), conversationId }, 'workflow_adoption_notice_failed');
    });
  return cwd;
}

async function resolveNewIsolation(
  scope: DispatchScope,
  estate: RunEstate,
  { adoptionLane, deps, run, preparedAiConfiguration, landing }: RunCheckoutInput
): Promise<RunCheckout> {
  const { platform, conversationId, codebase, userId } = scope;
  // A thread's checkout is resolved detached, after earlier starts in the thread may have
  // bound one to it, so its binding is read now rather than when the message arrived.
  const conversation =
    estate.kind === 'thread'
      ? await currentConversation(estate.conversation.id)
      : estate.conversation;
  const ownCheckout =
    estate.kind === 'worker' ||
    adoptionLane?.kind === 'checkout-branch' ||
    adoptionLane?.kind === 'fresh-worktree' ||
    landing !== undefined;
  // A thread switched to another project while this start waited is bound, if at all, to that
  // project's checkout, which this run must not take: its binding counts only for this project.
  const keepsBinding = !ownCheckout && conversation.codebase_id === codebase.id;
  const result = await validateAndResolveIsolation(
    // The resolver short-circuits on `existingEnvId` before hints are read (R7), so the
    // conversation's existing env would win over a checkout of its own: a worker's, a
    // checkout-branch or fresh-worktree adoption's, or a landing start's. Null it out, the
    // same shape the `stale_cleaned` retry sees.
    {
      ...conversation,
      codebase_id: codebase.id,
      ...(keepsBinding ? {} : { isolation_env_id: null }),
    },
    codebase,
    platform,
    // Its notices, a block's reason among them, go where the start was asked for.
    conversationId,
    ownCheckout ? ownCheckoutHints(scope, estate, adoptionLane, landing) : scope.isolationHints,
    false,
    userId,
    createRunWorktreeSetupExecutor(deps, run, preparedAiConfiguration.config)
  );
  if (estate.kind === 'worker')
    await db.updateConversation(estate.conversation.id, { cwd: result.cwd }).catch((e: unknown) => {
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

async function currentConversation(id: string): Promise<Conversation> {
  const conversation = await db.getConversationById(id);
  if (!conversation) throw new ConversationNotFoundError(id);
  return conversation;
}

/**
 * A worker's run, a checkout-branch or fresh-worktree adoption and a start cut from its
 * item's landing branch need a checkout of their own: a worktree an earlier run in the thread
 * holds was cut from another base. A landing also drops the platform's reuse hints (linked
 * issues, a PR branch), each of which could hand back such a worktree, and fetches as the
 * launching user.
 */
function ownCheckoutHints(
  { isolationHints }: DispatchScope,
  estate: RunEstate,
  adoptionLane: AdoptionLane | undefined,
  landing: DispatchLanding | undefined
): IsolationHints {
  return {
    ...(landing === undefined && estate.kind === 'thread' ? isolationHints : {}),
    // Unique per run: a shared id would key the reuse lookup to an earlier run's worktree,
    // dropping an adopted exact branch or the landing base. A task checkout is on its
    // generated branch, which completion removes.
    workflowId: estate.kind === 'worker' ? estate.conversationId : randomUUID(),
    workflowType: 'task',
    ...(adoptionLane?.kind === 'checkout-branch' ? { taskBranch: adoptionLane.taskBranch } : {}),
    ...(landing
      ? { landing: { branch: toBranchName(landing.branch), remoteEnv: landing.remoteEnv } }
      : {}),
  };
}
