/** What a followed `archon workflow run` prints of a run that failed before its first node. */
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { WorkflowCredentialPreflightError } from '@archon/workflows/run-preflight';
import { RunModelPresetValidationError } from '@archon/workflows/model-validation';
import { failureStopReason } from '@archon/workflows/workflow-run-failure';
import { makeContinuationRun } from '../test-support/workflow-continuation-fixture';
import { followStartedRun } from './workflow-run-follow';

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
let home = '';
let stderr: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = track(mkdtempSync(join(tmpdir(), 'archon-run-follow-end-')));
  process.env.ARCHON_HOME = home;
  stderr = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  stderr.mockRestore();
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

const INSPECT = 'Workflow run run-1 failed. Inspect it: archon workflow get run-1';

/** Follow a run whose launch already failed with `error`: the exit code and what it printed. */
async function followFailedLaunch(error: string, preflightRefusal: boolean) {
  const run = makeContinuationRun({
    status: 'failed',
    output_root: join(home, 'workspaces', 'acme', 'web'),
    metadata: {
      error,
      stop_reason: failureStopReason({ exitReason: 'launch_failed', preflightRefusal }),
    },
  });
  const host = {
    deps: {
      store: {
        getResourceStartRequest: async () => ({ status: 'admitted' }),
        getWorkflowRun: async () => run,
      },
    },
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  const start = {
    receiptId: 'receipt-1',
    workflowName: run.workflow_name,
    status: 'queued',
    runId: run.id,
  } as Parameters<typeof followStartedRun>[1];
  const code = await followStartedRun(host, start, home);
  return { code, printed: stderr.mock.calls.map((call: unknown[]) => String(call[0])).join('\n') };
}

test.each([
  new WorkflowCredentialPreflightError({ provider: 'codex', vendor: 'openai' }, 'not logged in'),
  new RunModelPresetValidationError({
    kind: 'effort-not-offered',
    binding: { kind: 'node', nodeId: 'one' },
    provider: 'claude',
    model: 'opus',
    effort: 'max',
    offered: ['low', 'high'],
    field: 'effort',
  }),
])('a start refused in preflight prints its refusal, then where to inspect it: %p', async error => {
  expect(await followFailedLaunch(error.message, true)).toEqual({
    code: 1,
    printed: `${error.message}\n${INSPECT}`,
  });
});

test('a launch that failed for another reason keeps its error to `workflow get`', async () => {
  expect(await followFailedLaunch('setup failed in /private/path', false)).toEqual({
    code: 1,
    printed: INSPECT,
  });
});
