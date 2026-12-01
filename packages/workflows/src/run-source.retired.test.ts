/**
 * A run whose files run-file retention removed is refused at the source-reading boundary,
 * naming retention: never a missing-capture integrity error, and never a fall back to live
 * discovery for a run that recorded no source.
 */
import { expect, test } from 'bun:test';
import type { WorkflowDeps } from './deps';
import { WorkflowSourceIntegrityError, resolveContinuationWorkflow } from './run-source';
import { RunFilesRetiredError } from './workflow-source';
import { WORKFLOW_SOURCE_METADATA_KEY } from './schemas/workflow-run';

// Discovery would need these; a retired run must not get that far.
const deps = {} as WorkflowDeps;
const retired = { id: 'run-1', workflow_name: 'review', files_retired_at: new Date(0) };

test.each([
  [
    'recorded a source that is now gone',
    {
      [WORKFLOW_SOURCE_METADATA_KEY]: {
        version: 1,
        root: '/archon/workspaces/o/r/workflow-source/runs/run-1',
        origin: '/archon/workspaces/o/r/source',
        captured_at: '2026-11-01T00:00:00.000Z',
        digest: 'a'.repeat(64),
      },
    },
  ],
  ['recorded no source, which would otherwise resolve live', {}],
])('a retired run that %s is refused with a retention error', async (_, metadata) => {
  const error = await resolveContinuationWorkflow(deps, { ...retired, metadata }, '/cwd').catch(
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(RunFilesRetiredError);
  expect(error).not.toBeInstanceOf(WorkflowSourceIntegrityError);
  expect((error as Error).message).toContain('run-file retention');
});
