/**
 * The workflow definition an adoption executes, and the worktree policy judged on it.
 *
 * An adopted lane carries its own `.archon`: a reused worktree runs the definition on its
 * branch, and a checked-out branch runs the one committed there. That definition, not the
 * registered checkout's, decides whether the adoption may run, so every surface that
 * admits an adoption (the run route, dispatch, both CLI modes) reads it from the lane
 * before judging. Dispatch judges the definition it actually captured; the others read
 * the same source without capturing it.
 */
import type { WorkflowDefinition } from '@archon/workflows/schemas/workflow';
import { withBranchLaunchSource } from '../workflows/branch-launch-source';
import {
  WorkflowAdoptionError,
  type AdoptionLane,
  type ResolvedWorkflowAdoption,
} from './workflow-adoption';

type NamedWorkflow = Pick<WorkflowDefinition, 'name' | 'worktree'>;

/**
 * The definition named `workflow.name` on the lane's own source: the reused worktree, or a
 * snapshot of the adopted branch. A fresh-worktree or in-place lane has no source of its
 * own and runs `workflow` as resolved. `undefined` when the lane's source lacks the workflow.
 */
export async function readAdoptionLaneWorkflow<W extends NamedWorkflow>(
  lane: AdoptionLane,
  codebasePath: string | undefined,
  workflow: W,
  discover: (cwd: string) => Promise<readonly W[]>
): Promise<W | undefined> {
  const named = (workflows: readonly W[]): W | undefined =>
    workflows.find(candidate => candidate.name === workflow.name);
  switch (lane.kind) {
    case 'reuse-worktree':
      return named(await discover(lane.environment.working_path));
    case 'checkout-branch':
      if (codebasePath === undefined)
        throw new Error('A checkout-branch adoption needs the repository path.');
      return withBranchLaunchSource(codebasePath, lane.taskBranch.branch, async snapshot =>
        named(await discover(snapshot))
      );
    case 'fresh-worktree':
    case 'in-place':
      return workflow;
  }
}

/**
 * A workflow that disables worktrees can adopt only in place: every other lane inherits a
 * worktree or branch, or cuts a fresh worktree. `workflow` must be the definition the lane
 * executes.
 */
export function assertAdoptionWorktreePolicy(
  { adoptedRun, lane }: ResolvedWorkflowAdoption,
  workflow: NamedWorkflow
): void {
  if (workflow.worktree?.enabled !== false || lane.kind === 'in-place') return;
  throw new WorkflowAdoptionError(
    `Cannot adopt run '${adoptedRun.id}': workflow '${workflow.name}' disables worktrees in ` +
      'the definition the adopted run would execute, so there is no worktree or branch estate ' +
      'to inherit. Drop the adoption or run a worktree-isolated workflow.'
  );
}

/**
 * Read the lane's definition and judge it. Refuses when the lane's source does not define
 * the workflow, as the dispatch would after capturing that source.
 */
export async function judgeAdoptionLaneWorkflow<W extends NamedWorkflow>(
  adoption: ResolvedWorkflowAdoption,
  codebasePath: string | undefined,
  workflow: W,
  discover: (cwd: string) => Promise<readonly W[]>
): Promise<W> {
  const laneWorkflow = await readAdoptionLaneWorkflow(
    adoption.lane,
    codebasePath,
    workflow,
    discover
  );
  if (laneWorkflow === undefined) {
    throw new WorkflowAdoptionError(
      `Cannot adopt run '${adoption.adoptedRun.id}': the checkout it continues does not ` +
        `define workflow '${workflow.name}'.`
    );
  }
  assertAdoptionWorktreePolicy(adoption, laneWorkflow);
  return laneWorkflow;
}
