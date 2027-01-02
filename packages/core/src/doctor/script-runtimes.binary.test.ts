// @archon-test-isolated
/** Doctor on a compiled Archon. Runs in its own process: it makes `BUNDLED_IS_BINARY` true. */
import { expect, mock, test } from 'bun:test';
import * as bundledBuild from '@archon/paths/bundled-build';

mock.module('@archon/paths/bundled-build', () => ({ ...bundledBuild, BUNDLED_IS_BINARY: true }));
const { checkScriptRuntimes } = await import('./script-runtimes');

const workflowRunning = (runtime: 'bun' | 'uv') =>
  ({
    workflow: {
      name: `runs-${runtime}`,
      description: 'a workflow with one script node',
      nodes: [{ id: 'step', kind: 'exec', script: 'job', runtime }],
    },
  }) as unknown as Parameters<typeof checkScriptRuntimes>[0][number];

test('a compiled Archon does not warn that bun is missing, though it still warns about uv', () => {
  const check = (...workflows: Parameters<typeof checkScriptRuntimes>[0]) =>
    checkScriptRuntimes(workflows, process.cwd(), { PATH: '' });
  expect(check(workflowRunning('bun'))).toMatchObject({
    status: 'pass',
    message: "bun runs on this Archon's own Bun",
  });
  const withUv = check(workflowRunning('bun'), workflowRunning('uv'));
  expect(withUv).toMatchObject([{ status: 'warn', message: expect.stringContaining('`uv`') }]);
});
