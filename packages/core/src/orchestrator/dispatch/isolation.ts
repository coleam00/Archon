import { randomUUID } from 'node:crypto';
import {
  IsolationBlockedError,
  readWorktreeBaseBranch,
  recordWorktreeAdoption,
} from '@archon/isolation';
import { toBranchName } from '@archon/git';
import * as sqlIsolation from '@archon/core/db/isolation-environments';
import { requireTerminalStatusWrite } from '@archon/workflows/terminal-status-write';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as db from '../../db/conversations';
import { toError } from '../../utils/error';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import { createRunWorktreeSetupExecutor } from '../../workflows/worktree-setup';
import { getLog } from '../agent-log';
import { validateAndResolveIsolation } from './isolation-resolver';
import type { DispatchLanding } from './landing';
import type {
  AdoptedEnvironment,
  AdoptionLane,
  DispatchScope,
  PreparedAiConfiguration,
} from './scope';

export interface ForegroundIsolation {
  cwd: string;
  cutFromCommit: string | undefined;
  resolvedBaseBranch?: string;
  ownedWorktree: OwnedWorktree | undefined;
  /** The registered environment whose worktree is `cwd`; absent in place or on resume. */
  worktreeEnvId?: string;
}

export interface ForegroundIsolationInput {
  workflow: ResolvedWorkflow;
  willContinueExistingRun: boolean;
  resumableRun: WorkflowRun | null;
  adoptedEnvironment: AdoptedEnvironment | undefined;
  adoptionLane: AdoptionLane | undefined;
  setupDeps: ReturnType<typeof createWorkflowDeps>;
  setupRun: WorkflowRun | undefined;
  preparedAiConfiguration: PreparedAiConfiguration | undefined;
  /** A new worktree's cut-from and the identity that fetches it. */
  landing: DispatchLanding | undefined;
}

/**
 * Validate and resolve isolation; `undefined` when isolation is blocked.
 * A workflow with `worktree.enabled: false` short-circuits the resolver entirely
 * and runs in the live checkout — no worktree creation, no env row. This is the
 * declarative equivalent of CLI `--no-worktree` for workflows that should always
 * run live (e.g. read-only triage, docs generation on the main checkout).
 */
export async function resolveForegroundIsolation(
  scope: DispatchScope,
  input: ForegroundIsolationInput
): Promise<ForegroundIsolation | undefined> {
  const { conversationId, codebase } = scope;
  const { workflow, willContinueExistingRun, resumableRun, adoptedEnvironment } = input;
  const live = { cutFromCommit: undefined, ownedWorktree: undefined };
  if (willContinueExistingRun && resumableRun?.working_path) {
    const cwd = resumableRun.working_path;
    const env = await sqlIsolation.findLatestByCodebaseAndWorkingPath(codebase.id, cwd, new Date());
    if (env?.status === 'active')
      await recordWorktreeAdoption(sqlIsolation, env, codebase.default_cwd);
    return { cwd, ...live };
  }
  if (adoptedEnvironment)
    return {
      cwd: await runInAdoptedWorktree(scope, adoptedEnvironment),
      ...live,
      worktreeEnvId: adoptedEnvironment.id,
      resolvedBaseBranch: readWorktreeBaseBranch(adoptedEnvironment.metadata),
    };
  if (workflow.worktree?.enabled === false) {
    getLog().info(
      { workflowName: workflow.name, conversationId, codebaseId: codebase.id },
      'workflow.worktree_disabled_by_policy'
    );
    return { cwd: codebase.default_cwd, ...live };
  }
  return resolveNewIsolation(scope, input);
}

/**
 * Adoption lane: the adopted run's worktree survives — run in it dirty-as-is
 * instead of cutting a fresh one (same shape as the background dispatch in
 * ./background.ts). Linking the env keeps isolation hygiene pointed at this
 * checkout.
 */
async function runInAdoptedWorktree(
  { conversation, conversationId }: DispatchScope,
  adoptedEnvironment: AdoptedEnvironment
): Promise<string> {
  const cwd = adoptedEnvironment.working_path;
  await db
    .updateConversation(conversation.id, {
      cwd,
      isolation_env_id: adoptedEnvironment.id,
    })
    .catch((e: unknown) => {
      getLog().warn({ err: toError(e), conversationId }, 'orchestrator.worker_cwd_persist_failed');
    });
  return cwd;
}

async function resolveNewIsolation(
  scope: DispatchScope,
  {
    workflow,
    adoptionLane,
    setupDeps,
    setupRun,
    preparedAiConfiguration,
    landing,
  }: ForegroundIsolationInput
): Promise<ForegroundIsolation | undefined> {
  const { platform, conversationId, conversation, codebase, userId } = scope;
  const ownCheckout =
    adoptionLane?.kind === 'checkout-branch' ||
    adoptionLane?.kind === 'fresh-worktree' ||
    landing !== undefined;
  try {
    const result = await validateAndResolveIsolation(
      // The resolver short-circuits on `existingEnvId` before hints are read (R7), so the
      // conversation's existing env would win over a checkout of its own — a checkout-branch
      // or fresh-worktree adoption, or a landing start. Null it out — same shape the
      // `stale_cleaned` retry sees.
      {
        ...conversation,
        codebase_id: codebase.id,
        ...(ownCheckout ? { isolation_env_id: null } : {}),
      },
      codebase,
      platform,
      conversationId,
      ownCheckout
        ? ownCheckoutHints(scope.isolationHints, adoptionLane, landing)
        : scope.isolationHints,
      false,
      userId,
      setupRun && preparedAiConfiguration
        ? createRunWorktreeSetupExecutor(setupDeps, setupRun, preparedAiConfiguration.config)
        : undefined
    );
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
          cutFromCommit: undefined,
          resolvedBaseBranch: result.resolvedBaseBranch,
          ownedWorktree: undefined,
          worktreeEnvId: result.env?.id,
        };
  } catch (error) {
    if (!(error instanceof IsolationBlockedError)) throw error;
    if (setupRun)
      await requireTerminalStatusWrite(
        setupDeps.store.failWorkflowRun(setupRun.id, error.message, {
          exitReason: 'launch_failed',
        }),
        { workflowRunId: setupRun.id, site: 'foreground.worktree_setup_failed' }
      );
    getLog().warn(
      {
        reason: error.reason,
        conversationId,
        codebaseId: codebase.id,
        workflowName: workflow.name,
      },
      'isolation_blocked'
    );
    return undefined;
  }
}

/**
 * A checkout-branch or fresh-worktree adoption and a start cut from its item's landing
 * branch need a checkout of their own: a worktree an earlier run in this conversation holds
 * was cut from another base. A landing also drops the platform's reuse hints (linked issues,
 * a PR branch), each of which could hand back such a worktree, and fetches as the launching
 * user.
 */
function ownCheckoutHints(
  isolationHints: DispatchScope['isolationHints'],
  adoptionLane: AdoptionLane | undefined,
  landing: DispatchLanding | undefined
): DispatchScope['isolationHints'] {
  return {
    ...(landing === undefined ? isolationHints : {}),
    // Unique per dispatch: a shared id would key the reuse lookup to an earlier run's
    // worktree, dropping an adopted exact branch or the landing base.
    workflowId: randomUUID(),
    workflowType: 'task',
    ...(adoptionLane?.kind === 'checkout-branch' ? { taskBranch: adoptionLane.taskBranch } : {}),
    ...(landing
      ? { landing: { branch: toBranchName(landing.branch), remoteEnv: landing.remoteEnv } }
      : {}),
  };
}
