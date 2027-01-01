// @archon-test-isolated
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { copyFile, mkdir, readFile, writeFile } from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  createMockDeps,
  createMockPlatform,
  createMockStore,
  dagOptions,
  makeWorkflowRun,
  mockSendQueryDag,
  persistedEvents,
} from './test-utils';
import { executeDagWorkflow } from '../dag-executor';
import { nodeOutcomesListingSchema, type NodeOutcomesListing } from '../schemas/node-outcomes';
import { RUN_GRAPH_METADATA_KEY } from '../schemas/terminal-record';
import type { DagNode } from '../schemas';

/** A node joined past every outcome, copying the listing it was handed. */
function reporter(dependsOn: string[]): DagNode {
  return {
    id: 'report',
    kind: 'exec',
    runtime: 'sh',
    // Braced form: reads the reserved process environment, not an engine substitution.
    script: 'cp "${NODE_OUTCOMES_FILE}" "$ARTIFACTS_DIR/observed-outcomes.json"',
    depends_on: dependsOn,
    trigger_rule: 'all_done',
  } as DagNode;
}

describe('executeDagWorkflow -- node outcomes listing', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `dag-outcomes-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(testDir, { recursive: true });
  });

  afterEach(async () => {
    await removeTempTree(testDir);
  });

  async function observed(): Promise<NodeOutcomesListing> {
    return nodeOutcomesListingSchema.parse(
      JSON.parse(await readFile(join(testDir, 'artifacts', 'observed-outcomes.json'), 'utf8'))
    );
  }

  it('tells a node joined past a failure which nodes failed, were skipped or completed', async () => {
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        cwd: testDir,
        workflow: {
          name: 'outcomes-top-level',
          nodes: [
            {
              id: 'broken',
              kind: 'exec',
              runtime: 'sh',
              script: 'echo "{\\"ok\\":false}"; exit 3',
            },
            {
              id: 'fine',
              kind: 'exec',
              runtime: 'sh',
              script: 'echo "{\\"ok\\":true}"',
              output_format: {
                type: 'object',
                properties: { ok: { type: 'boolean' } },
                required: ['ok'],
              },
            },
            {
              id: 'after',
              kind: 'exec',
              runtime: 'sh',
              script: 'echo after',
              depends_on: ['broken'],
            },
            reporter(['after', 'fine']),
          ] as DagNode[],
        },
        workflowRun: makeWorkflowRun('outcomes-top-level'),
      })
    );

    const listing = await observed();
    expect(listing.run_id).toBe('outcomes-top-level');
    expect(listing.first_failed_node).toBe('broken');
    const byId = new Map(listing.nodes.map(entry => [entry.node_id, entry]));
    const broken = byId.get('broken');
    expect(broken?.state).toBe('failed');
    expect(broken?.error).toBeString();
    // A failed node's output is never handed on, even when it printed JSON.
    expect(broken && 'output' in broken).toBe(false);
    expect(byId.get('fine')).toMatchObject({ state: 'completed', output: { ok: true } });
    expect(byId.get('after')).toMatchObject({
      state: 'skipped',
      reason: 'trigger_rule',
      cause: { kind: 'upstream_failed', origin: 'broken' },
    });
    expect(byId.get('report')?.state).toBe('running');
  });

  /**
   * Run `a` then `report`, which fails until the marker file exists, and resume the run once
   * it does. Returns the listing `report` read on each pass.
   */
  async function firstAndResumed(
    report: DagNode,
    marker: string
  ): Promise<[NodeOutcomesListing, NodeOutcomesListing]> {
    const store = createMockStore();
    const pass = async (
      priorCompletedNodes?: Map<string, { output: string }>
    ): Promise<NodeOutcomesListing> => {
      await executeDagWorkflow(
        dagOptions({
          deps: createMockDeps(store),
          cwd: testDir,
          workflow: {
            name: 'outcomes-reader',
            nodes: [{ id: 'a', kind: 'exec', runtime: 'sh', script: 'echo a' } as DagNode, report],
          },
          workflowRun: makeWorkflowRun('outcomes-reader', {
            metadata: { [RUN_GRAPH_METADATA_KEY]: { node_ids: ['a', 'report'] } },
          }),
          priorCompletedNodes,
        })
      );
      return observed();
    };
    const reportEnds = (): string[] =>
      persistedEvents(store)
        .filter(event => event.step_name === 'report')
        .map(event => event.event_type)
        .filter(type => type === 'node_failed' || type === 'node_completed');

    const first = await pass();
    expect(reportEnds()).toEqual(['node_failed']);
    await writeFile(marker, '');
    const resumed = await pass(new Map([['a', { output: 'a' }]]));
    expect(reportEnds()).toEqual(['node_failed', 'node_completed']);
    return [first, resumed];
  }

  const readerRunning: NodeOutcomesListing = {
    run_id: 'outcomes-reader',
    first_failed_node: null,
    nodes: [
      { node_id: 'a', state: 'completed' },
      { node_id: 'report', state: 'running' },
    ],
  };

  it('shows a script node itself as running, on a first run and after its failure is resumed', async () => {
    const marker = join(testDir, 'marker');
    const report = {
      id: 'report',
      kind: 'exec',
      runtime: 'bun',
      script: `
        const { copyFileSync, existsSync } = require('node:fs');
        copyFileSync(process.env.NODE_OUTCOMES_FILE, process.env.ARTIFACTS_DIR + '/observed-outcomes.json');
        if (!existsSync(${JSON.stringify(marker)})) process.exit(1);
      `,
      depends_on: ['a'],
    } as DagNode;

    expect(await firstAndResumed(report, marker)).toEqual([readerRunning, readerRunning]);
  });

  it('shows an agent node itself as running, on a first run and after its failure is resumed', async () => {
    const marker = join(testDir, 'marker');
    const original = mockSendQueryDag.getMockImplementation();
    mockSendQueryDag.mockImplementation(async function* (prompt) {
      await copyFile(String(prompt), join(testDir, 'artifacts', 'observed-outcomes.json'));
      if (!existsSync(marker)) throw new Error('unauthorized');
      yield { type: 'agent_message_chunk', text: 'done' };
      yield { type: 'result', sessionId: 'outcomes-session' };
    });
    try {
      const report = {
        id: 'report',
        kind: 'agent',
        source: { kind: 'inline', prompt: '$NODE_OUTCOMES_FILE' },
        depends_on: ['a'],
      } as DagNode;

      expect(await firstAndResumed(report, marker)).toEqual([readerRunning, readerRunning]);
    } finally {
      if (original) mockSendQueryDag.mockImplementation(original);
    }
  });

  it('records each loop_group iteration of a body node separately', async () => {
    const counterFile = join(testDir, 'outcomes-counter').replace(/\\/g, '/');
    await executeDagWorkflow(
      dagOptions({
        deps: createMockDeps(),
        platform: createMockPlatform(),
        conversationId: 'conv-outcomes-loop',
        cwd: testDir,
        workflow: {
          name: 'outcomes-loop',
          nodes: [
            {
              id: 'rounds',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'false',
                max_iterations: 3,
                fresh_context: false,
                nodes: [
                  {
                    id: 'work',
                    kind: 'exec',
                    runtime: 'sh',
                    // Keeps the listing each iteration saw, then completes in
                    // iteration 1 and fails in iteration 2.
                    script: `n=$(cat "${counterFile}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counterFile}"; cp "\${NODE_OUTCOMES_FILE}" "$ARTIFACTS_DIR/iteration-$n.json"; [ $n -lt 2 ] || exit 4; echo "{\\"n\\":$n}"`,
                    output_format: {
                      type: 'object',
                      properties: { n: { type: 'number' } },
                      required: ['n'],
                    },
                    depends_on: [],
                  },
                ],
              },
              depends_on: [],
            },
            reporter(['rounds']),
          ] as DagNode[],
        },
        workflowRun: makeWorkflowRun('outcomes-loop'),
        artifactsDir: join(testDir, 'artifacts'),
      })
    );

    const listing = await observed();
    const work = listing.nodes.filter(entry => entry.node_id === 'rounds.work');
    expect(work).toEqual([
      {
        node_id: 'rounds.work',
        state: 'completed',
        loop_group_path: [{ groupId: 'rounds', iteration: 1 }],
        output: { n: 1 },
      },
      expect.objectContaining({
        node_id: 'rounds.work',
        state: 'failed',
        loop_group_path: [{ groupId: 'rounds', iteration: 2 }],
      }),
    ]);
    expect(listing.nodes.find(entry => entry.node_id === 'rounds')?.state).toBe('failed');

    // Iteration 2 already sees iteration 1's completed entry beside its own.
    const second = nodeOutcomesListingSchema.parse(
      JSON.parse(await readFile(join(testDir, 'artifacts', 'iteration-2.json'), 'utf8'))
    );
    expect(second.nodes.filter(entry => entry.node_id === 'rounds.work')).toEqual([
      {
        node_id: 'rounds.work',
        state: 'completed',
        loop_group_path: [{ groupId: 'rounds', iteration: 1 }],
        output: { n: 1 },
      },
      {
        node_id: 'rounds.work',
        state: 'running',
        loop_group_path: [{ groupId: 'rounds', iteration: 2 }],
      },
    ]);
    expect(listing.first_failed_node).toBe('rounds.work');
  });
});
