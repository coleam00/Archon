// @archon-test-isolated
/**
 * A compiled Archon runs a host `runtime: bun` step on its own Bun and a container step on the
 * image's `bun`. Runs in its own process because it makes `BUNDLED_IS_BINARY` true.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as git from '@archon/git';
import * as bundledBuild from '@archon/paths/bundled-build';
import { EMBEDDED_BUN_SCRIPT_FLAG } from '@archon/paths/embedded-script-flag';
import { removeTempTree } from '@archon/paths/test-utils';
import {
  createMockDeps,
  dagOptions,
  makeWorkflowRun,
  nodeDockerCalls,
  nodeExecCalls,
  persistedEvents,
  spyOnNodeExec,
} from '../../test-utils';
import type { ExecNode } from '../../../schemas';

mock.module('@archon/paths/bundled-build', () => ({ ...bundledBuild, BUNDLED_IS_BINARY: true }));
const { executeDagWorkflow } = await import('../../../dag-executor');

const CLI = '/opt/archon/archon';
const inlineNode: ExecNode = {
  id: 'inline',
  kind: 'exec',
  script: 'console.log("inline")',
  runtime: 'bun',
};
const namedNode: ExecNode = { id: 'named', kind: 'exec', script: 'job', runtime: 'bun' };

describe('a compiled Archon dispatching bun script steps', () => {
  let testDir: string;
  let savedCliCommand: string | undefined;

  beforeEach(async () => {
    testDir = join(
      tmpdir(),
      `dag-script-embedded-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    await mkdir(join(testDir, '.archon', 'scripts'), { recursive: true });
    await writeFile(join(testDir, '.archon', 'scripts', 'job.ts'), 'console.log("named")');
    savedCliCommand = process.env.ARCHON_CLI_COMMAND;
    process.env.ARCHON_CLI_COMMAND = JSON.stringify([CLI]);
  });

  afterEach(async () => {
    if (savedCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
    else process.env.ARCHON_CLI_COMMAND = savedCliCommand;
    await removeTempTree(testDir);
  });

  async function run(
    node: ExecNode,
    execContext: { kind: 'host' } | { kind: 'container'; containerId: string }
  ) {
    const deps = createMockDeps();
    await executeDagWorkflow(
      dagOptions({
        deps,
        cwd: testDir,
        workflow: { name: 'embedded-dispatch', nodes: [node] },
        workflowRun: makeWorkflowRun(`embedded-${node.id}`),
        execContext,
      })
    );
    return deps;
  }

  it('runs an inline and a named step through the CLI command and the hidden flag on the host', async () => {
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      await run(inlineNode, { kind: 'host' });
      await run(namedNode, { kind: 'host' });
      const [inline, named] = nodeExecCalls(execSpy.mock.calls) as [
        [string, string[], { input?: string }],
        [string, string[], { input?: string }],
      ];
      expect(inline[0]).toBe(CLI);
      expect(inline[1]).toEqual([
        EMBEDDED_BUN_SCRIPT_FLAG,
        expect.stringContaining('script-api'),
        '-',
      ]);
      expect(inline[2].input).toBe('console.log("inline")');
      expect(named[0]).toBe(CLI);
      expect(named[1]).toEqual([
        EMBEDDED_BUN_SCRIPT_FLAG,
        inline[1][1],
        expect.stringMatching(/job\.ts$/),
      ]);
    } finally {
      execSpy.mockRestore();
    }
  });

  it.each([inlineNode, namedNode])(
    'sends a container $id step to the image bun, not the host CLI',
    async node => {
      const dockerSpy = spyOn(git, 'execFileAsync').mockImplementation(async () => {
        throw new Error('Error response from daemon: No such container');
      });
      try {
        await run(node, { kind: 'container', containerId: 'script-container' });
        const calls = nodeDockerCalls(dockerSpy.mock.calls);
        expect(calls.length).toBeGreaterThan(0);
        const dispatched = calls.flatMap(([, args]) => args);
        expect(dispatched).toContain('bun');
        expect(dispatched).not.toContain(CLI);
        expect(dispatched).not.toContain(EMBEDDED_BUN_SCRIPT_FLAG);
      } finally {
        dockerSpy.mockRestore();
      }
    }
  );

  it('fails the step as a config failure when no CLI command was published', async () => {
    delete process.env.ARCHON_CLI_COMMAND;
    const execSpy = spyOnNodeExec().mockResolvedValue({ stdout: 'ok\n', stderr: '' });
    try {
      const deps = await run(inlineNode, { kind: 'host' });
      expect(nodeExecCalls(execSpy.mock.calls)).toHaveLength(0);
      const failed = persistedEvents(deps.store).find(event => event.event_type === 'node_failed');
      expect(failed?.data?.error).toContain('ARCHON_CLI_COMMAND');
    } finally {
      execSpy.mockRestore();
    }
  });
});
