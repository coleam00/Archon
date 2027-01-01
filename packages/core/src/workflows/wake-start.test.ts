import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { prepareWorkflowSource, preparedWorkflowSourceRecord } from '@archon/workflows/run-source';
import { createWakeMapping } from './wake-start';

const track = trackTempRoots();

test('a waiting run whose workflow names a variable that is now refused still wakes (#8977)', async () => {
  const root = track(mkdtempSync(join(tmpdir(), 'wake-start-')));
  mkdirSync(join(root, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(root, '.archon', 'workflows', 'host.yaml'),
    JSON.stringify({
      name: 'host',
      description: 'Waited before the update',
      inputs: { issue: {} },
      nodes: [{ id: 'fix', prompt: 'Fix this: $CONTEXT' }],
    })
  );
  const loadConfig = async () => ({
    assistant: 'claude' as const,
    assistants: { claude: {}, codex: {} },
    commands: {},
  });
  const source = await prepareWorkflowSource({ loadConfig }, { sourceRoot: root });
  track(source.anchor.root);

  // Any problem refuses the wake. The undeclared input shows that the definition was read.
  const problems = (input: string): Promise<string[]> =>
    createWakeMapping({ loadConfig }).inputProblems(
      {
        bindingId: 'checks-done',
        bindingRevision: null,
        hostId: 'host-1',
        runAsUserId: 'user-1',
        resource: 'checks',
        overlap: 'queue',
        launch: { cwd: root, workflowName: 'host', inputs: {}, isolation: { kind: 'default' } },
        wake: {
          workflowName: 'host',
          wait: 'checks',
          about: 'a'.repeat(40),
          inputs: { issue: { input } },
        },
      },
      { runId: 'run-1', metadata: { workflow_source: preparedWorkflowSourceRecord(source, {}) } }
    );
  expect(await problems('issue')).toEqual([]);
  expect(await problems('other')).toEqual([
    "input 'issue' reads 'other', which 'host' does not declare",
  ]);
});
