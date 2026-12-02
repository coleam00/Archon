// @archon-test-isolated
import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { clearPlatformPolicies, setPlatformPolicies } from '@archon/core/platforms/registry';
import { trackTempRoots } from '@archon/paths/test-utils';
import * as loader from '@archon/workflows/loader';
import { captureCommand } from '../test-support/command';
import { workflowListCommand } from './workflow-list';

const trackRoot = trackTempRoots();

test('one workflow list reads each definition once', async () => {
  const root = trackRoot(await mkdtemp(join(tmpdir(), 'workflow-list-discovery-')));
  const workflows = join(root, 'project', '.archon', 'workflows');
  await mkdir(workflows, { recursive: true });
  await writeFile(
    join(workflows, 'once.yaml'),
    'name: once\ndescription: Read once\nnodes:\n  - id: say\n    bash: echo once\n'
  );
  setPlatformPolicies(defaultPlatformPolicies);
  const parse = spyOn(loader, 'parseWorkflow');
  try {
    const result = await captureCommand({ ARCHON_HOME: join(root, 'home') }, () =>
      workflowListCommand(join(root, 'project'))
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('  once\n');
    const reads = parse.mock.calls.filter(([, filename]) => filename.endsWith('once.yaml'));
    expect(reads).toHaveLength(1);
  } finally {
    parse.mockRestore();
    clearPlatformPolicies();
  }
});
