/**
 * Where an admitted resource start works: in place, in a worktree of its own (cut fresh, on
 * an explicit branch's reusable checkout, or at a pull request's head: `pr_head`), or in the
 * checkout another run handed it (`checkout_handoff`). Preparation picks the lane and
 * admission keys it; this lays it out when the run starts.
 */
import { execFileAsync, toBranchName, toRepoPath, type BranchName } from '@archon/git';
import { refusePromisedCheckout, type IsolationEnvironmentRow } from '@archon/isolation/types';
import {
  checkWorktreeStartable,
  getIsolationProvider,
  readWorktreeBaseBranch,
  recordWorktreeAdoption,
  type TaskIsolationRequest,
  type WorktreeSetupExecutor,
} from '@archon/isolation';
import {
  readAsksCheckout,
  readCheckoutHandoff,
  readPrHead,
  readResourceStartReceiptId,
  startCause,
  type StartCause,
  type CheckoutHandoff,
  type CheckoutHandoffRunMetadata,
  type PreparedWorkflowLaunch,
} from '@archon/workflows/schemas/resource-start';
import type { ExecuteWorkflowOptions } from '@archon/workflows/executor';
import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { OwnedWorktree, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { runProjectConfigRoot } from '@archon/workflows/workflow-source';
import { adoptRegisteredWorktree, resolveWorkflowAdoption } from '../operations/workflow-adoption';
import { ensureIsolationConfigured } from '../orchestrator/dispatch/isolation-resolver';
import type { Codebase } from '../schemas/codebase';
import { askingWorktreeGone } from './asks-settled';
import type { WorkflowHost } from './host-store';
import { createRegisteredWorktree, type RegisteredWorktreeInput } from './registered-worktree';

/**
 * The lane of a start on another run's checkout. A stage that mutates its checkout
 * continues on the hand-off's branch, so admission keys it by that branch and two never
 * work in it at once. A read-only stage gets its own checkout on a generated branch cut at
 * the hand-off's commit, so checks run beside each other and cannot move the branch.
 */
export function handoffIsolation(
  handoff: CheckoutHandoff,
  workflow: ResolvedWorkflow,
  codebase: Codebase
): {
  isolation: PreparedWorkflowLaunch['execution']['isolation'];
  lane: CheckoutHandoffRunMetadata['lane'];
} {
  assertWorktreeStart(workflow, codebase, `run '${handoff.runId}''s checkout`);
  return workflow.mutates_checkout === false
    ? { isolation: { kind: 'worktree', fromBranch: handoff.commit }, lane: 'copy' }
    : { isolation: { kind: 'worktree', branch: handoff.branch }, lane: 'continue' };
}

/**
 * Refuse a start on a checkout it is given (`what`: another run's, or a pull request's
 * head) when it would have no git worktree to work in.
 */
export function assertWorktreeStart(
  workflow: ResolvedWorkflow,
  codebase: Codebase,
  what: string
): void {
  if (codebase.kind === 'folder')
    throw new Error(`Folder project '${codebase.name}' has no git checkout to start on ${what}.`);
  if (workflow.worktree?.enabled === false)
    throw new Error(`Workflow '${workflow.name}' runs in place, so it cannot start on ${what}.`);
}

/**
 * Refuse, before admission, a worktree lane that is already known to fail, so it never
 * takes a slot or records a run. A named branch may reuse a checkout at execution, so its
 * cut is not checked; admission decides that checkout. With a remote the base is not checked: creation
 * fetches it, and the item's landing branch can replace it when the run starts
 * (`landingLane`).
 */
export async function assertLaneStartable(
  lane: PreparedWorkflowLaunch['execution']['isolation'],
  codebase: Codebase
): Promise<void> {
  if (lane.kind !== 'worktree' || lane.branch) return;
  ensureIsolationConfigured();
  // Before admission there is no capture yet; the base is checked under the checkout's config.
  await checkWorktreeStartable(worktreeLaneRequest(lane, codebase, '', {}, codebase.default_cwd));
}

/**
 * The healthy registered worktree a named branch would reuse, or undefined. Refuses one
 * the checkout lease says is promised to another start (open asks or waits, or a start
 * handed it), read on the hand-off arm alone so a run also holding it does not hide it.
 */
async function promisedBranchWorktree(
  host: WorkflowHost,
  branch: string,
  codebase: Codebase
): Promise<IsolationEnvironmentRow | undefined> {
  const existing = await host.records.isolation.findActiveByWorkflow(codebase.id, 'task', branch);
  if (!existing || !(await getIsolationProvider().healthCheck(existing.working_path)))
    return undefined;
  refusePromisedCheckout(
    existing.working_path,
    await host.records.isolation.readCheckoutHolder(existing.id, { handoffOnly: true })
  );
  return existing;
}

type WorktreeLaneSpec = Extract<
  PreparedWorkflowLaunch['execution']['isolation'],
  { kind: 'worktree' }
>;

interface WorktreeLane {
  cwd: string;
  envId: string;
  cutFromCommit?: string;
  resolvedBaseBranch?: string;
  ownedWorktree?: OwnedWorktree;
}

/** An explicit branch names one reusable checkout, so repeated starts share it. */
async function adoptBranchWorktree(
  host: WorkflowHost,
  lane: WorktreeLaneSpec,
  codebase: Codebase
): Promise<WorktreeLane | undefined> {
  if (!lane.branch) return undefined;
  // Read again at execution: the hand-off may have been promised after admission.
  const existing = await promisedBranchWorktree(host, lane.branch, codebase);
  if (!existing) return undefined;
  await recordWorktreeAdoption(host.records.isolation, existing, codebase.default_cwd);
  const resolvedBaseBranch = readWorktreeBaseBranch(existing.metadata);
  return { cwd: existing.working_path, envId: existing.id, resolvedBaseBranch };
}

/** The base commit a run's definitions were captured at; see `TaskIsolationRequest.startCommit`. */
type StartCommit = { commit: string; branch: BranchName };

/**
 * Where a fresh worktree's cut comes from besides the lane's `fromBranch`: the commit the
 * run's definitions were captured at, or the pull-request head the lane names, which the
 * cut fetches when it is not here yet.
 */
type LaneCut = Pick<TaskIsolationRequest, 'startCommit' | 'prHead'>;

function worktreeLaneRequest(
  lane: WorktreeLaneSpec,
  codebase: Codebase,
  identifier: string,
  cut: LaneCut,
  configRoot: string
): RegisteredWorktreeInput['request'] {
  const fromBranch = lane.fromBranch ? toBranchName(lane.fromBranch) : undefined;
  const defaultBranch = codebase.default_branch?.trim();
  return {
    workflowType: 'task',
    identifier: lane.branch ?? identifier,
    taskBranch:
      lane.branch || fromBranch
        ? {
            kind: 'new',
            ...(lane.branch ? { branch: toBranchName(lane.branch) } : {}),
            ...(fromBranch ? { fromBranch } : {}),
          }
        : undefined,
    baseBranch: defaultBranch ? toBranchName(defaultBranch) : undefined,
    baseOverride: lane.baseOverride ? toBranchName(lane.baseOverride) : undefined,
    ...cut,
    codebaseId: codebase.id,
    codebaseName: codebase.name,
    canonicalRepoPath: toRepoPath(codebase.default_cwd),
    configRoot,
    description: `Resource start: ${identifier}`,
  };
}

async function worktreeLane(
  host: WorkflowHost,
  lane: WorktreeLaneSpec,
  codebase: Codebase,
  identifier: string,
  platformType: string,
  userId: string | undefined,
  setupExecutor: WorktreeSetupExecutor,
  cut: LaneCut,
  configRoot: string
): Promise<WorktreeLane> {
  ensureIsolationConfigured();
  const adopted = await adoptBranchWorktree(host, lane, codebase);
  if (adopted) return adopted;
  const created = await createRegisteredWorktree(host.records.isolation, {
    request: worktreeLaneRequest(lane, codebase, identifier, cut, configRoot),
    setupExecutor,
    createdByPlatform: platformType,
    ...(userId ? { createdByUserId: userId } : {}),
  });
  return {
    cwd: created.env.workingPath,
    envId: created.envId,
    ...(created.ownedWorktree ? { ownedWorktree: created.ownedWorktree } : {}),
    ...(created.cutFromCommit !== undefined ? { cutFromCommit: created.cutFromCommit } : {}),
    ...(created.resolvedBaseBranch !== undefined
      ? { resolvedBaseBranch: created.resolvedBaseBranch }
      : {}),
  };
}

/**
 * Refuse a hand-off whose branch is gone or moved off the commit the source run ended on.
 * Both lanes check it: a `copy` would otherwise start on a commit its branch has left.
 */
async function assertBranchAtHandoff(codebase: Codebase, handoff: CheckoutHandoff): Promise<void> {
  // Every worktree of a repository shares its branch refs, so the tip read in the
  // repository is the one a reused worktree has checked out.
  let tip: string;
  try {
    tip = (
      await execFileAsync(
        'git',
        [
          '-C',
          codebase.default_cwd,
          'rev-parse',
          '--verify',
          `refs/heads/${handoff.branch}^{commit}`,
        ],
        { timeout: 10000 }
      )
    ).stdout.trim();
  } catch (error) {
    throw new Error(
      `Branch '${handoff.branch}' that run '${handoff.runId}' handed on could not be read: ${(error as Error).message}; its hand-off is refused.`,
      { cause: error }
    );
  }
  if (tip !== handoff.commit)
    throw new Error(
      `Branch '${handoff.branch}' is at ${tip.slice(0, 12)} but run '${handoff.runId}' ended at ${handoff.commit.slice(0, 12)}; its hand-off is refused.`
    );
}

/**
 * Lay out a `continue` hand-off: the worktree the source run left, or its branch checked
 * out again when that worktree is gone. Refused when the branch is gone or has moved off
 * the commit the source run ended on, so a start never runs on work it was not handed and
 * never falls back to the base branch. The branch is not this run's generated one, so its
 * end never removes the checkout; `archon isolation cleanup` does, as for `--adopt`.
 */
async function continueLane(
  host: WorkflowHost,
  handoff: CheckoutHandoff,
  codebase: Codebase,
  platformType: string,
  userId: string | undefined,
  setupExecutor: WorktreeSetupExecutor,
  configRoot: string
): Promise<WorktreeLane> {
  ensureIsolationConfigured();
  const { lane } = await resolveWorkflowAdoption({
    adoptedRunId: handoff.runId,
    deps: {
      getRun: id => host.deps.store.getWorkflowRun(id),
      findEnvironmentByPath: (...args) =>
        host.records.isolation.findLatestByCodebaseAndWorkingPath(...args),
    },
    codebaseId: codebase.id,
    codebasePath: codebase.default_cwd,
    codebaseKind: codebase.kind,
  });
  if (lane.kind === 'in-place')
    throw new Error(`Run '${handoff.runId}' ran in place, so it left no checkout to continue.`);
  if (lane.kind === 'fresh-worktree')
    throw new Error(
      `Run '${handoff.runId}' released its worktree and branch, so it left no checkout to continue.`
    );
  // A newer environment at the same path can be on another branch.
  const branch =
    lane.kind === 'reuse-worktree' ? lane.environment.branch_name : lane.taskBranch.branch;
  if (branch !== handoff.branch)
    throw new Error(
      `Run '${handoff.runId}' handed on branch '${handoff.branch}', but its checkout is now on '${branch ?? 'no branch'}'; its hand-off is refused.`
    );
  await assertBranchAtHandoff(codebase, handoff);
  if (lane.kind === 'reuse-worktree') {
    const env = await adoptRegisteredWorktree(host.records.isolation, lane, codebase.default_cwd);
    return {
      cwd: env.working_path,
      envId: env.id,
      resolvedBaseBranch: readWorktreeBaseBranch(env.metadata),
    };
  }
  const created = await createRegisteredWorktree(host.records.isolation, {
    request: {
      workflowType: 'task',
      identifier: handoff.branch,
      taskBranch: lane.taskBranch,
      codebaseId: codebase.id,
      codebaseName: codebase.name,
      canonicalRepoPath: toRepoPath(codebase.default_cwd),
      configRoot,
      description: `Resource start: continue run ${handoff.runId}`,
    },
    setupExecutor,
    createdByPlatform: platformType,
    ...(userId ? { createdByUserId: userId } : {}),
  });
  return {
    cwd: created.env.workingPath,
    envId: created.envId,
    ...(created.ownedWorktree ? { ownedWorktree: created.ownedWorktree } : {}),
  };
}

/**
 * A start its asks' answers caused takes the asking run's checkout only while the worktree
 * that holds it is still there: settling checked it, and a start that runs later checks it
 * again, so neither lane recreates it from the branch. Other hand-offs may recreate it. A
 * start a limit requested in place of a refused one took that start's hand-off, so the
 * refused start's cause decides.
 */
async function assertAskingWorktree(
  host: WorkflowHost,
  run: Pick<WorkflowRun, 'metadata'>
): Promise<void> {
  const cause = await handoffCause(host, readResourceStartReceiptId(run.metadata));
  if (cause?.kind !== 'asks_settled') return;
  const asking = await host.deps.store.getWorkflowRun(cause.runId);
  const recorded = asking ? readAsksCheckout(asking) : undefined;
  const gone =
    recorded === undefined || !('handoff' in recorded)
      ? `run '${cause.runId}', which left the asks, no longer records the checkout it handed on`
      : askingWorktreeGone(cause.runId, recorded);
  if (gone !== undefined)
    throw new Error(
      `${gone}; its hand-off is refused. Run '${asking?.workflow_name ?? 'the asking workflow'}' again on the item.`
    );
}

/** The cause of the start receipt `receiptId`, or of the start an at-limit start replaced. */
async function handoffCause(
  host: WorkflowHost,
  receiptId: string | undefined
): Promise<StartCause | null> {
  const receipt = receiptId ? await host.deps.store.getStartReceipt(receiptId) : null;
  const cause = receipt ? startCause(receipt) : null;
  return cause?.kind === 'start_limit' ? handoffCause(host, cause.receiptId) : cause;
}

export interface ExecutionLane {
  cwd: string;
  /** Absent for an in-place run. */
  envId?: string;
  cutFromCommit?: string;
  resolvedBaseBranch?: string;
  ownedWorktree?: OwnedWorktree;
}

/** What the engine learns about the checkout from the lane its run was placed in. */
export function executionLaneOptions(
  lane: ExecutionLane
): Pick<
  ExecuteWorkflowOptions,
  'ownedWorktree' | 'worktreeEnvId' | 'cutFromCommit' | 'resolvedBaseBranch'
> {
  return {
    ownedWorktree: lane.ownedWorktree,
    // Set only for a worktree lane: the registered environment whose checkout is `cwd`.
    worktreeEnvId: lane.envId,
    ...(lane.cutFromCommit !== undefined ? { cutFromCommit: lane.cutFromCommit } : {}),
    resolvedBaseBranch: lane.resolvedBaseBranch,
  };
}

/** Lay out the lane an admitted run was prepared with. */
export async function executionLane(
  host: WorkflowHost,
  input: {
    run: Pick<WorkflowRun, 'id' | 'workflow_name' | 'user_id' | 'metadata'>;
    lane: PreparedWorkflowLaunch['execution']['isolation'];
    /** Cut a fresh worktree here; a hand-off lane ignores it. */
    startCommit?: StartCommit;
    codebase: Codebase;
    /** The prepared cwd, where an in-place run works. */
    cwd: string;
    platformType: string;
    setupExecutor: WorktreeSetupExecutor;
  }
): Promise<ExecutionLane> {
  const { run, lane, codebase, platformType, setupExecutor } = input;
  const userId = run.user_id ?? undefined;
  const handoff = readCheckoutHandoff(run);
  if (handoff) await assertAskingWorktree(host, run);
  const configRoot = runProjectConfigRoot(run.metadata, codebase.default_cwd);
  if (handoff?.lane === 'continue')
    return continueLane(host, handoff, codebase, platformType, userId, setupExecutor, configRoot);
  if (handoff?.lane === 'copy') await assertBranchAtHandoff(codebase, handoff);
  if (lane.kind === 'in-place') return { cwd: input.cwd };
  // A pull-request head is checked out detached at the commit preparation read and recorded,
  // in a worktree of the run's own, so concurrent starts on one pull request never share one.
  const prHead = readPrHead(run);
  const cut: LaneCut = prHead
    ? { prHead: { commit: prHead.commit, ref: prHead.ref } }
    : handoff || !input.startCommit
      ? {}
      : { startCommit: input.startCommit };
  return worktreeLane(
    host,
    lane,
    codebase,
    `${run.workflow_name}-${run.id.slice(0, 8)}`,
    platformType,
    userId,
    setupExecutor,
    cut,
    configRoot
  );
}
