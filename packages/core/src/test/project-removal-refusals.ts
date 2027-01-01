/**
 * One error of each project-removal refusal kind, as `deleteProject` throws it. The operator
 * conformance suite runs every case through each surface; keyed by kind, a new kind fails
 * type-check here until it has a case.
 */
import { runHolder, WorktreeRegistrationChangedError } from '@archon/isolation/types';
import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
} from '../db/codebase-delete-error';
import {
  ProjectCheckoutsHeldError,
  ProjectCloneHoldsOtherCheckoutsError,
  ProjectClonePathUnreadableError,
  ProjectWorkspaceRetainedError,
  ProjectWorktreeCleanupError,
  type ProjectRemovalRefusal,
} from '../operations/project-delete';

export const PROJECT_REMOVAL_REFUSAL_CASES: Record<ProjectRemovalRefusal['kind'], () => Error> = {
  checkouts_held: () =>
    new ProjectCheckoutsHeldError('codebase-1', [
      { envId: 'env-1', holder: runHolder({ id: 'run-1', status: 'running' }) },
    ]),
  clone_holds_other_checkouts: () =>
    new ProjectCloneHoldsOtherCheckoutsError('codebase-1', ['project other at /workspaces/other']),
  clone_path_unreadable: () =>
    new ProjectClonePathUnreadableError('/workspaces/other', { code: 'EACCES' }),
  active_containers: () => new ActiveContainerEnvironmentsError(['env-container']),
  active_worktrees: () => new ActiveWorktreeEnvironmentsError(['env-worktree']),
  registration_changed: () => new WorktreeRegistrationChangedError('env-1'),
  worktree_cleanup_failed: () => new ProjectWorktreeCleanupError('env-1', new Error('git refused')),
  workspace_retained: () =>
    new ProjectWorkspaceRetainedError(
      { kind: 'clone', path: '/workspaces/acme/widget/source' },
      new Error('EBUSY')
    ),
};
