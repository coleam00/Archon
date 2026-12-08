import { describe, expect, test } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { makeRun } from '../test/orchestrator-agent-fixtures';
import { resolveProjectRun } from './run-id';

const PROJECT = 'project-a';

/** The store's prefix query: project-scoped, at most two rows. */
function storeOf(runs: readonly WorkflowRun[]) {
  return {
    findWorkflowRunsByIdPrefix: async (prefix: string, codebaseId: string) =>
      runs.filter(run => run.codebase_id === codebaseId && run.id.startsWith(prefix)).slice(0, 2),
  };
}

const first = makeRun({ id: 'abcd1234-0000-4000-8000-000000000001', codebase_id: PROJECT });
const second = makeRun({ id: 'abcd1234-0000-4000-8000-000000000002', codebase_id: PROJECT });
const foreign = makeRun({ id: 'ffff0000-0000-4000-8000-000000000003', codebase_id: 'project-b' });

describe('resolveProjectRun', () => {
  test('a unique prefix resolves to its run', async () => {
    const resolution = await resolveProjectRun(storeOf([first, foreign]), 'abcd1234', PROJECT);
    expect(resolution).toEqual({ kind: 'found', run: first });
  });

  test('a prefix matching two runs is ambiguous', async () => {
    const resolution = await resolveProjectRun(storeOf([first, second]), 'abcd1234', PROJECT);
    expect(resolution).toEqual({
      kind: 'ambiguous',
      message:
        "Run id 'abcd1234' matches more than one run in this project. Use more characters or the full id.",
    });
  });

  test('a reference matching nothing in the project is not found', async () => {
    const resolution = await resolveProjectRun(storeOf([foreign]), 'ffff0000', PROJECT);
    expect(resolution).toEqual({
      kind: 'none',
      message: "No workflow run 'ffff0000' in this project.",
    });
  });

  test('an undashed full id resolves a dashed stored id', async () => {
    const undashed = first.id.replaceAll('-', '').toUpperCase();
    const resolution = await resolveProjectRun(storeOf([first]), undashed, PROJECT);
    expect(resolution).toEqual({ kind: 'found', run: first });
  });

  test('a full id never resolves to a different run', async () => {
    const store = { findWorkflowRunsByIdPrefix: async () => [second] };
    const resolution = await resolveProjectRun(store, first.id, PROJECT);
    expect(resolution.kind).toBe('none');
  });
});
