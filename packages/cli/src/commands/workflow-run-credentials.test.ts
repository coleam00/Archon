import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import {
  mockDiscoverWorkflowsWithConfig,
  createTestWorkflowHost,
} from '../test-support/workflow-command-harness';

import { describe, it, expect, spyOn, mock } from 'bun:test';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import { executeResumedRun } from './workflow-run-owned';

const trackTempRoot = trackTempRoots();

describe('executeResumedRun credential refusal', () => {
  it('refuses a resume whose native login is gone, checked in its checkout, before execution', async () => {
    const checkout = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-cli-resume-cred-')));
    const codebases = await import('@archon/core/db/codebases');
    const { executeWorkflow } = await import('@archon/workflows/executor');
    mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
      workflows: [makeTestWorkflowWithSource({ name: 'native-run', provider: 'claude' })],
      errors: [],
    });
    (codebases.findCodebaseByDefaultCwd as ReturnType<typeof mock>).mockResolvedValueOnce({
      id: 'cb',
      name: 'test/repo',
      default_cwd: '/test/path',
      kind: 'repo',
    });
    const host = createTestWorkflowHost();
    const original = host.deps.getAgentProvider;
    const check = mock(
      async (_request: Parameters<ReturnType<typeof original>['checkCredential']>[0]) => ({
        state: 'not_connected' as const,
        source: 'native' as const,
      })
    );
    host.deps.getAgentProvider = id => ({ ...original(id), checkCredential: check });
    (executeWorkflow as ReturnType<typeof mock>).mockClear();
    const consoleSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        executeResumedRun(host, '/test/path', 'native-run', 'go', {
          continuationRun: makeContinuationRun({
            id: 'run-dead',
            working_path: checkout,
            workflow_name: 'native-run',
            codebase_id: null,
            status: 'failed',
          }),
        })
      ).rejects.toThrow('no usable login');
    } finally {
      consoleSpy.mockRestore();
    }
    expect(check.mock.calls[0]?.[0]).toMatchObject({ cwd: checkout });
    expect(executeWorkflow).not.toHaveBeenCalled();
  });
});
