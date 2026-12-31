import { describe, expect, test } from 'bun:test';
import { runHolder, WorktreeRemovalInProgressError } from '@archon/isolation/types';
import { currentProcessOwner } from '@archon/paths/process-owner';
import {
  ActiveContainerEnvironmentsError,
  ActiveWorktreeEnvironmentsError,
  WorktreeRegistrationChangedError,
} from '../db/codebase-delete-error';
import {
  ProjectCheckoutsHeldError,
  ProjectCloneHoldsOtherCheckoutsError,
  ProjectClonePathUnreadableError,
  ProjectWorkspaceRetainedError,
  ProjectWorktreeCleanupError,
  projectRemovalRefusalOf,
  type ProjectRemovalRefusal,
} from './project-delete';

describe('projectRemovalRefusalOf', () => {
  const holder = runHolder({ id: 'run-1', status: 'running' });
  const cases: [Error, ProjectRemovalRefusal['kind']][] = [
    [new ProjectCheckoutsHeldError('codebase-1', [{ envId: 'env-1', holder }]), 'checkouts_held'],
    [
      new ProjectCloneHoldsOtherCheckoutsError('codebase-1', ['project other at /x']),
      'clone_holds_other_checkouts',
    ],
    [new ProjectClonePathUnreadableError('/x', new Error('EACCES')), 'clone_path_unreadable'],
    [new ActiveContainerEnvironmentsError(['env-1']), 'active_containers'],
    [new ActiveWorktreeEnvironmentsError(['env-1']), 'active_worktrees'],
    [new WorktreeRegistrationChangedError('env-1'), 'registration_changed'],
    [new WorktreeRemovalInProgressError('env-1', currentProcessOwner), 'registration_changed'],
    [new ProjectWorktreeCleanupError('env-1', new Error('busy')), 'worktree_cleanup_failed'],
    [new ProjectWorkspaceRetainedError('/x', new Error('EBUSY')), 'workspace_retained'],
  ];

  test.each(cases)('%p is a %p refusal carrying its message', (error, kind) => {
    expect(projectRemovalRefusalOf(error)).toEqual({ kind, message: error.message });
  });

  test('an unexpected error is not a refusal', () => {
    expect(projectRemovalRefusalOf(new Error('x'))).toBeUndefined();
    expect(projectRemovalRefusalOf('x')).toBeUndefined();
  });
});
