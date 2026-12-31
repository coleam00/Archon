// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  createMockDeps,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  minimalConfig,
  mockSendQueryDag,
  persistedEvents,
  type TestWorkflowDefinition,
} from './test-utils';
import type { WorkflowConfig } from '../deps';
import * as bundleInventory from '../defaults/bundle-inventory';
import { formatPackagedResourceReference } from '../packaged-workflow';
import type { AgentNode } from '../schemas';
import {
  captureWorkflowSource,
  capturedSourceRoots,
  type WorkflowSourceRoots,
} from '../workflow-source';
import { executeDagWorkflow } from '../dag-executor';

let root: string;
let project: string;
let prompts: string[];

// `dag/test-utils` points the bundled folder at a missing path; the switch for bundled
// commands is only shown by a bundled command that resolves.
const paths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...paths,
  getBundledWorkflowsPath: () => join(root, 'bundled'),
}));

const configured: WorkflowConfig = { ...minimalConfig, commands: { folder: 'tools/cmds' } };

async function write(path: string, body: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

const command = (id: string, name = 'hello'): AgentNode => ({
  id,
  kind: 'agent',
  source: { kind: 'command', name },
});

/** Each node's failure, or null when it completed, after a run of `nodes`. */
async function run(
  nodes: TestWorkflowDefinition['nodes'],
  config: WorkflowConfig,
  workflowSourceRoots?: WorkflowSourceRoots
): Promise<Record<string, string | null>> {
  const store = createMockStore();
  await executeDagWorkflow(
    dagOptions({
      deps: createMockDeps(store),
      cwd: project,
      config,
      workflowSourceRoots,
      workflow: { name: 'command-source', nodes },
      workflowRun: makeWorkflowRun('command-source'),
    })
  );
  const outcomes: Record<string, string | null> = {};
  for (const { event_type, step_name, data } of persistedEvents(store)) {
    if (step_name === undefined) continue;
    if (event_type === 'node_completed') outcomes[step_name] = null;
    if (event_type === 'node_failed') outcomes[step_name] = String(data?.error);
  }
  return outcomes;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-command-source-'));
  project = join(root, 'project');
  await write(join(project, 'tools', 'cmds', 'hello.md'), 'Hello from tools');
  prompts = [];
  mockSendQueryDag.mockImplementation(async function* (prompt: string) {
    prompts.push(prompt);
    yield { type: 'agent_message_chunk', text: 'done' };
    yield { type: 'result', sessionId: 'session' };
  });
});

afterEach(() => removeTempTree(root));

describe('where a run finds its commands', () => {
  it('uses the configured folder at the top level and inside a loop_group without a prepared source', async () => {
    const outcomes = await run(
      [
        command('top'),
        {
          id: 'group',
          kind: 'loop_group',
          depends_on: ['top'],
          loop_group: {
            until_bash: 'true',
            max_iterations: 1,
            fresh_context: true,
            nodes: [command('body')],
          },
        },
      ],
      configured
    );

    expect(outcomes).toEqual({ top: null, 'group.body': null, group: null });
    expect(prompts).toEqual([
      expect.stringContaining('Hello from tools'),
      expect.stringContaining('Hello from tools'),
    ]);
  });

  it('uses the configured folder for a composed fan-out body without a prepared source', async () => {
    await write(
      join(project, '.archon', 'workflows', 'block.yaml'),
      'name: block\ndescription: composed block\nmutates_checkout: false\nnodes:\n  - id: greet\n    command: hello\n'
    );
    const outcomes = await run(
      [
        {
          id: 'fan',
          kind: 'compose_fan_out',
          include: 'block',
          fan_out: { items: '["a"]', as: 'item', max_parallel: 1, join: 'all_success' },
        },
      ],
      configured
    );

    expect(outcomes.fan).toBeNull();
    expect(prompts).toEqual([expect.stringContaining('Hello from tools')]);
  });

  it("ignores the target project's folder when the run's own source sets none", async () => {
    const source = join(root, 'source');
    await write(join(source, '.archon', 'commands', 'other.md'), 'Other');
    const capture = await captureWorkflowSource({
      sourceRoot: source,
      captureRoot: join(root, 'capture'),
    });

    const { top } = await run([command('top')], configured, capturedSourceRoots(capture.anchor));

    expect(top).toContain("Command 'hello' not found (searched: .archon/commands, ");
    expect(top).not.toContain('tools/cmds');
    expect(prompts).toEqual([]);
  });

  it('honours the bundled-commands switch of the config without a prepared source', async () => {
    const index = spyOn(bundleInventory, 'readBundleIndex').mockResolvedValue(['shipped']);
    try {
      await write(join(root, 'bundled', 'shipped', 'flow', 'commands', 'review.md'), 'Bundled');
      const nodes = [
        command(
          'top',
          formatPackagedResourceReference(
            { source: 'bundled', pack: 'shipped', workflow: 'flow' },
            'review'
          )
        ),
      ];
      const withDefaults = (loadDefaultCommands: boolean): WorkflowConfig => ({
        ...minimalConfig,
        defaults: { loadDefaultCommands },
      });

      expect((await run(nodes, withDefaults(true))).top).toBeNull();
      expect((await run(nodes, withDefaults(false))).top).toContain("Command 'review' not found");
    } finally {
      index.mockRestore();
    }
  });
});
