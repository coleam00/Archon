import type { ResolvedWorkflow } from '@archon/workflows/schemas/workflow';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { Codebase } from '../../types';
import { prepareLaunchBase, remoteReadEnv } from '../../workflows/launch-base';
import type { createWorkflowDeps } from '../../workflows/store-adapter';

/** Where a fresh dispatch on an item lands, and the identity that reads and fetches it. */
export interface DispatchLanding {
  /** The item's landing branch: the new worktree's cut-from and the run's `$BASE_BRANCH`. */
  branch: string;
  /** The launching user's GitHub credential, or its scrub; the probe and the fetch both use it. */
  remoteEnv: NodeJS.ProcessEnv;
}

/**
 * The landing of a fresh dispatch that continues a run on an item, decided on the workflow
 * the dispatch executes and the checkout it runs in, so the refusal and the run cannot
 * disagree. It works in the project checkout when that workflow disables worktrees and no
 * adopted worktree carries it; on an item with a landing branch that is refused
 * (`LandingBranchRefusedError`) before anything is cut or published. Undefined when the
 * dispatch continues no run on an item that records a branch.
 */
export async function prepareDispatchLanding(input: {
  deps: ReturnType<typeof createWorkflowDeps>;
  codebase: Codebase;
  continuedRun: Pick<WorkflowRun, 'item_id'> | undefined;
  workflow: Pick<ResolvedWorkflow, 'worktree'>;
  inAdoptedWorktree: boolean;
  userId: string | undefined;
}): Promise<DispatchLanding | undefined> {
  const { deps, codebase, userId } = input;
  let env: Promise<NodeJS.ProcessEnv> | undefined;
  const remoteEnv = (): Promise<NodeJS.ProcessEnv> =>
    (env ??= remoteReadEnv(deps, codebase, userId));
  const base = await prepareLaunchBase(deps.store, codebase, {
    continuedRun: input.continuedRun,
    inPlace: input.workflow.worktree?.enabled === false && !input.inAdoptedWorktree,
    remoteEnv,
  });
  return base && { branch: base.branch, remoteEnv: await remoteEnv() };
}
