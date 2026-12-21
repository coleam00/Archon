// @archon-test-isolated
/** The runtime check of a compiled Archon. Runs in its own process: it makes `BUNDLED_IS_BINARY` true. */
import { expect, mock, test } from 'bun:test';
import * as bundledBuild from '@archon/paths/bundled-build';

mock.module('@archon/paths/bundled-build', () => ({ ...bundledBuild, BUNDLED_IS_BINARY: true }));
const { scriptRuntimeOnHostPath } = await import('./script-runtime');

test('a compiled Archon needs no bun on the PATH, but still needs uv', () => {
  const host = { cwd: process.cwd(), envVars: { PATH: '' } };
  expect(scriptRuntimeOnHostPath('bun', host)).toBe(true);
  expect(scriptRuntimeOnHostPath('uv', host)).toBe(false);
});

test('validating a workflow reports no missing-runtime issue for bun, and still one for uv', async () => {
  const { providerRegistry } = await import('@archon/providers');
  const { validateWorkflowResources } = await import('./validator');
  const { makeTestResolvedWorkflow } = await import('./test-utils');
  const workflow = makeTestResolvedWorkflow({
    name: 'test',
    nodes: [
      { id: 'js', script: 'console.log(1)', runtime: 'bun' },
      { id: 'py', script: 'print(1)', runtime: 'uv' },
    ],
  });
  const issues = await validateWorkflowResources(workflow, process.cwd(), providerRegistry, {
    env: { PATH: '' },
  });
  expect(issues.filter(issue => issue.field === 'runtime').map(issue => issue.nodeId)).toEqual([
    'py',
  ]);
});
