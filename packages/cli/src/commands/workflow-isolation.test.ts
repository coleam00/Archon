import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import * as chatScope from '../workflow-scope';
import {
  mockResolveContinuationWorkflow,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';
import type { Codebase } from '@archon/core/schemas/codebase';
import { describe, it, expect, afterEach, spyOn, mock } from 'bun:test';
import { executeResumedRun } from './workflow-run-owned';
import { resolveResumeCodebase } from './workflow-isolation';

const codebases = await import('@archon/core/db/codebases');
const core = await import('@archon/core');
const executor = await import('@archon/workflows/executor');

const project: Codebase = {
  id: 'cb-child',
  name: 'owner/child',
  repository_url: null,
  default_cwd: '/parent/projects/child',
  storage_key: null,
  default_branch: null,
  ai_assistant_type: null,
  kind: 'repo',
  commands: {},
  created_at: new Date(0),
  updated_at: new Date(0),
};

describe('resolveResumeCodebase', () => {
  afterEach(() => {
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>)
      .mockReset()
      .mockResolvedValue(null);
    (codebases.getCodebase as ReturnType<typeof mock>).mockReset().mockResolvedValue(null);
  });

  it('takes the project the run records', async () => {
    (codebases.getCodebase as ReturnType<typeof mock>).mockResolvedValueOnce(project);
    expect(await resolveResumeCodebase(createTestWorkflowHost(), '/anywhere', project.id)).toBe(
      project
    );
  });

  it('refuses a recorded project whose row is gone', async () => {
    await expect(
      resolveResumeCodebase(createTestWorkflowHost(), '/anywhere', 'cb-gone')
    ).rejects.toThrow('Project "cb-gone" no longer exists.');
  });

  it('refuses a directory in no registered project, and registers nothing', async () => {
    const register = core.registerRepository as ReturnType<typeof mock>;
    register.mockClear();
    await expect(
      resolveResumeCodebase(createTestWorkflowHost(), '/unregistered', undefined)
    ).rejects.toThrow('Cannot resume: this directory belongs to no registered project.');
    expect(register).not.toHaveBeenCalled();
  });

  it('names a failed project lookup as one, with its cause', async () => {
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockRejectedValueOnce(
      new Error('database busy')
    );
    await expect(
      resolveResumeCodebase(createTestWorkflowHost(), '/parent/projects/child', undefined)
    ).rejects.toThrow('Cannot resume workflow: project lookup failed.\nError: database busy');
  });
});

describe('executeResumedRun — chat project scope', () => {
  it('refuses resuming a foreign project run before reading its source', async () => {
    const scopeSpy = spyOn(chatScope, 'readChatProjectScope').mockReturnValue(project.id);
    const lookup = spyOn(codebases, 'getCodebase').mockImplementation(async id =>
      id === project.id ? project : null
    );
    mockResolveContinuationWorkflow.mockClear();
    (executor.executeWorkflow as ReturnType<typeof mock>).mockClear();
    try {
      await expect(
        executeResumedRun(createTestWorkflowHost(), project.default_cwd, 'probe', 'go', {
          continuationRun: makeContinuationRun({
            id: 'foreign-run',
            codebase_id: 'cb-parent',
            workflow_name: 'probe',
            status: 'paused',
          }),
        })
      ).rejects.toThrow('/setproject');
      expect(mockResolveContinuationWorkflow).not.toHaveBeenCalled();
      expect(executor.executeWorkflow).not.toHaveBeenCalled();
    } finally {
      scopeSpy.mockRestore();
      lookup.mockRestore();
    }
  });
});
