// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { workflowDefinitionSchema } from '../schemas';
import { createMockDeps, createMockStore, dagOptions, makeWorkflowRun, ready } from './test-utils';

describe('until_bash ended by a signal', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'until-bash-'));
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  const untilBash = 'echo probing; kill -KILL $$';
  // Windows has no signals to report.
  it.skipIf(process.platform === 'win32')(
    'names the signal and what the check printed',
    async () => {
      const store = createMockStore();
      const workflow = workflowDefinitionSchema.parse({
        name: 'killed-check',
        description: 'The check of a loop is killed',
        nodes: [
          {
            id: 'poll',
            loop: {
              until_bash: untilBash,
              max_iterations: 2,
              nodes: [{ id: 'work', bash: 'echo working' }],
            },
          },
        ],
      });

      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: ready(workflow),
          workflowRun: makeWorkflowRun('killed-check'),
        })
      );

      const failed = store.createWorkflowEvent.mock.calls
        .map(([event]) => event)
        .find(event => event.event_type === 'node_failed' && event.step_name === 'poll');
      expect(failed?.data?.error).toStartWith(
        "Loop node 'poll' until_bash failed [signal SIGKILL]"
      );
      expect(failed?.data?.error).toEndWith(': probing');
    }
  );
});

describe('until_bash with a path variable', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'until-bash-'));
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  it('reads the exact path without quotes', async () => {
    const store = createMockStore();
    const workflow = workflowDefinitionSchema.parse({
      name: 'path-check',
      description: 'The check of a loop names a path variable',
      nodes: [
        {
          id: 'poll',
          loop: {
            nodes: [{ id: 'work', bash: 'echo working' }],
            until_bash: "test $DOCS_DIR/out.md = 'C:\\a  b\\docs/out.md'",
            max_iterations: 1,
          },
        },
      ],
    });

    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(store),
        cwd: testDir,
        docsDir: 'C:\\a  b\\docs',
        workflow: ready(workflow),
        workflowRun: makeWorkflowRun('path-check'),
      })
    );

    const ended = store.createWorkflowEvent.mock.calls
      .map(([event]) => event)
      .filter(event => event.step_name === 'poll')
      .map(event => event.event_type);
    expect(ended).toContain('node_completed');
  });
});
