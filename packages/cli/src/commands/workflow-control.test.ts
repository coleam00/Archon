/**
 * Tests for the control commands: a resumed run's detached owner (`continueResumedRun`).
 */
import { mockLogger, createTestWorkflowHost } from '../test-support/workflow-command-harness';
import { describe, it, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import * as fs from 'node:fs';
import { continueResumedRun } from './workflow-control';
import {
  DETACHED_RESUME_RECEIPT_ENV,
  DETACHED_RESUME_RECEIPT_FD,
} from '../utils/detached-resume-receipt';

/** Each discovery call's path, and whether it judged an already admitted run. */
function discoveries(spy: ReturnType<typeof mock>): { cwd: unknown; admitted: boolean }[] {
  return spy.mock.calls.map(call => ({
    cwd: call[0],
    admitted: (call[3] as { admittedRun?: boolean } | undefined)?.admittedRun === true,
  }));
}

describe('control commands on an unknown run', () => {
  it('resume throws when the run is not found', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(null);
    await expect(continueResumedRun(createTestWorkflowHost(), 'missing-id')).rejects.toThrow(
      'Workflow run not found: missing-id'
    );
  });
});

describe('continueResumedRun', () => {
  const trackTempRoot = trackTempRoots();
  let consoleSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    mockLogger.error.mockClear();
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  /** The row the operator's check reads, and then the resume itself. */
  function storedRun(row: Partial<WorkflowRun>): void {
    const { getWorkflowRun } = require('@archon/core/db/workflows');
    (getWorkflowRun as ReturnType<typeof mock>)
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce(row);
  }

  it('should throw when run is not resumable', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-1',
      workflow_name: 'test',
      status: 'completed',
    });

    await expect(continueResumedRun(createTestWorkflowHost(), 'run-1')).rejects.toThrow(
      "Cannot resume run with status 'completed'"
    );
  });

  it('refuses a run with no working path, naming the command that starts it again', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-no-path',
      workflow_name: 'implement',
      status: 'failed',
      working_path: null,
      parent_run_id: null,
      metadata: {},
    });

    await expect(continueResumedRun(createTestWorkflowHost(), 'run-no-path')).rejects.toThrow(
      'Start it again with runRestart (on the CLI: `archon workflow restart --run run-no-path`).'
    );
  });

  it('refuses a cancelled run, naming the command that starts it again', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    const cancelled = {
      id: 'run-gone',
      workflow_name: 'implement',
      status: 'cancelled',
      parent_run_id: null,
      metadata: {},
    };
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce(cancelled);

    await expect(continueResumedRun(createTestWorkflowHost(), 'run-gone')).rejects.toThrow(
      'with runRestart (on the CLI: `archon workflow restart --run run-gone`).'
    );
  });

  it('sends its launcher the refusal it meets, typed, before it exits', async () => {
    const workflowDb = await import('@archon/core/db/workflows');
    (workflowDb.getWorkflowRun as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'run-gone',
      workflow_name: 'implement',
      status: 'cancelled',
      parent_run_id: null,
      metadata: {},
    });
    const write = spyOn(fs, 'writeFileSync').mockImplementation(() => {});
    const close = spyOn(fs, 'closeSync').mockImplementation(() => {});
    process.env[DETACHED_RESUME_RECEIPT_ENV] = '1';
    try {
      await expect(continueResumedRun(createTestWorkflowHost(), 'run-gone')).rejects.toThrow();
      const [fd, line] = write.mock.calls[0] as [number, string];
      expect(fd).toBe(DETACHED_RESUME_RECEIPT_FD);
      expect(JSON.parse(line)).toMatchObject({
        ok: false,
        refusal: {
          code: 'not_resumable',
          final: true,
          restartCommand: 'archon workflow restart --run run-gone',
        },
      });
    } finally {
      Reflect.deleteProperty(process.env, DETACHED_RESUME_RECEIPT_ENV);
      write.mockRestore();
      close.mockRestore();
    }
  });

  it('should discover workflows from codebase.default_cwd, not working_path', async () => {
    // Regression test for #1663: when working_path is a worktree or workspace
    // clone that lacks the user's local workflow YAML, discovery must fall back
    // to codebase.default_cwd so the file is still found.
    const codebaseDb = await import('@archon/core/db/codebases');
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    storedRun({
      id: 'run-1663',
      workflow_name: 'my-approval-workflow',
      status: 'failed',
      user_message: 'go',
      working_path: trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-worktree-without-yaml-'))),
      codebase_id: 'cb-with-yaml',
    });

    (codebaseDb.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb-with-yaml',
      name: 'owner/repo',
      default_cwd: '/users/me/source-repo-with-yaml',
    });

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await continueResumedRun(createTestWorkflowHost(), 'run-1663');
    } catch {
      // downstream failure is acceptable — we only need to assert the discovery cwd
    }

    expect(discoveries(discoverSpy)).toContainEqual({
      cwd: '/users/me/source-repo-with-yaml',
      admitted: true,
    });
  });

  it('should fall back to working_path for discovery when codebase_id is missing', async () => {
    const workflowDiscovery = await import('@archon/workflows/workflow-discovery');

    const worktree = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-old-worktree-')));
    storedRun({
      id: 'run-no-codebase',
      workflow_name: 'legacy',
      status: 'failed',
      user_message: 'go',
      working_path: worktree,
      codebase_id: null,
    });

    const discoverSpy = workflowDiscovery.discoverWorkflowsWithConfig as ReturnType<typeof mock>;
    discoverSpy.mockClear();
    discoverSpy.mockResolvedValueOnce({ workflows: [], errors: [] });

    try {
      await continueResumedRun(createTestWorkflowHost(), 'run-no-codebase');
    } catch {
      // downstream failure is acceptable
    }

    expect(discoveries(discoverSpy)).toContainEqual({ cwd: worktree, admitted: true });
  });

  // Cleanup removes a failed run's worktree once its outcome is settled (#4090). Looking for
  // its workflow in the missing directory must not fail first, as "not found".
  it('refuses a run whose worktree is gone before looking for its workflow (#4090)', async () => {
    storedRun({
      id: 'run-4090',
      workflow_name: 'implement',
      status: 'failed',
      user_message: 'go',
      working_path: join(tmpdir(), 'archon-removed-worktree-4090'),
      codebase_id: null,
    });
    await expect(continueResumedRun(createTestWorkflowHost(), 'run-4090')).rejects.toThrow(
      'its working directory does not exist on host'
    );
  });
});
