// @archon-test-isolated
import {
  NO_PROVIDER_INSTALLED_MESSAGE,
  NoDefaultProviderError,
  type ProviderRegistry,
} from '@archon/provider-contract';
import { providerRegistry } from '@archon/providers';
import { loadMcpConfig } from '@archon/providers/mcp/config';
import { describe, test, expect, beforeEach, afterEach, afterAll, mock, spyOn } from 'bun:test';
import { chmod, mkdtemp, mkdir, writeFile, rm, symlink as fsSymlink } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders, registerPiProvider } from '@archon/providers/in-process';

// Bootstrap provider registry (needed by capability-driven checks in validator).
// Pi supplies a provider whose mcp capability is false.
clearRegistry();
registerBuiltinProviders();
registerPiProvider();

import { buildAiProfile, resolveInstallModel } from './model-validation';
import {
  assistantModelDefaults,
  resolveNodeModel,
  resolveWorkflowModelScope,
} from './node-model-resolution';
import {
  makeWorkflowResult,
  validateWorkflowResources,
  validateCommand,
  discoverAvailableCommands,
  scriptRuntimesOf,
  workflowTargetIssues,
} from './validator';
import type { WorkflowDefinition, AgentNode, DagNode, ResolvedWorkflow } from './schemas';
import { resolveWorkflow } from './graph-plan';
import { dagNodeSchema, namedResumeProblem } from './schemas';
import { discoverWorkflows } from './workflow-discovery';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';
import { collapseWorkflowScope } from './include/workflow-scope';
import { assertRunCapabilities, walkProviderInvokingNodes } from './dag/capability-preflight';
import { makeTestResolvedWorkflow, runStart as providerRunStart } from './test-utils';
import { removeTempTree } from '@archon/paths/test-utils';
import { formatPackagedResourceReference } from './packaged-workflow';
import { writeFakeBundle } from './test-fake-bundle';
import * as bundleInventory from './defaults/bundle-inventory';

// The bundled set these tests resolve against: a fake pack, never the shipped one. Binary
// mode reads the records; source mode reads the tree through the bundled root and index.
const bundleRoot = await mkdtemp(join(tmpdir(), 'validator-bundle-'));
afterAll(() => removeTempTree(bundleRoot));
const fakeBundle = await writeFakeBundle(
  bundleRoot,
  {
    'fake/review/fake-review.yaml':
      'name: fake-review\ndescription: Review fixture.\nnodes:\n  - id: check\n    command: check\n',
    'fake/review/commands/check.md': 'Check the change against its contract.\n',
  },
  ['fake']
);
const actualDefaults = await import('./defaults/bundled-defaults');
mock.module('./defaults/bundled-defaults', () => ({ ...actualDefaults, ...fakeBundle }));
const actualPaths = await import('@archon/paths');
mock.module('@archon/paths', () => ({
  ...actualPaths,
  getBundledWorkflowsPath: () => bundleRoot,
}));
spyOn(bundleInventory, 'readBundleIndex').mockResolvedValue(['fake']);

// =============================================================================
// Test helpers
// =============================================================================

let tmpDir: string;
let tmpHomeDir: string;
let originalArchonHome: string | undefined;
let originalArchonDocker: string | undefined;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'validator-test-'));
  tmpHomeDir = await mkdtemp(join(tmpdir(), 'validator-home-'));
  originalArchonHome = process.env.ARCHON_HOME;
  originalArchonDocker = process.env.ARCHON_DOCKER;
  process.env.ARCHON_HOME = tmpHomeDir;
  delete process.env.ARCHON_DOCKER;
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
  await rm(tmpHomeDir, { recursive: true, force: true });
  if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalArchonHome;
  if (originalArchonDocker === undefined) delete process.env.ARCHON_DOCKER;
  else process.env.ARCHON_DOCKER = originalArchonDocker;
});

/** The test project's live roots with bundled commands off. */
const noDefaults = () =>
  liveSourceRoots(tmpDir, { ...DEFAULT_WORKFLOW_SOURCE_CONFIG, load_default_commands: false });

/** A workflow as discovery hands it to validation: its own scope collapsed onto its nodes. */
function makeWorkflow(
  name: string,
  nodes: WorkflowDefinition['nodes'],
  provider?: string,
  scope?: Partial<WorkflowDefinition>
): ResolvedWorkflow {
  return resolveWorkflow(
    collapseWorkflowScope({
      name,
      description: 'test workflow',
      nodes,
      ...(provider && { provider }),
      ...scope,
    })
  );
}

async function createCommandFile(name: string, content = '# Do something'): Promise<void> {
  const dir = join(tmpDir, '.archon', 'commands');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.md`), content);
}

// =============================================================================
// validateWorkflowResources — command nodes
// =============================================================================

describe('validateWorkflowResources — command nodes', () => {
  test('no command error when the command file exists', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow('test', [
      { id: 'step1', kind: 'agent', source: { kind: 'command', name: 'my-command' } } as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(issue => issue.field === 'command')).toEqual([]);
    expect(issues.filter(issue => issue.level === 'error').map(issue => issue.field)).toEqual([
      'provider',
    ]);
  });

  test('an empty loop or packaged command is an error on its node and field', async () => {
    await createCommandFile('turn', ' \n');
    const packCommands = join(tmpDir, '.archon', 'workflows', 'team-pack', 'release', 'commands');
    await mkdir(packCommands, { recursive: true });
    await writeFile(join(packCommands, 'publish.md'), ' \n');
    const publish = formatPackagedResourceReference(
      { source: 'project', pack: 'team-pack', workflow: 'release' },
      'publish'
    );
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [
        { id: 'repeat', loop: { command: 'turn', until_bash: 'true', max_iterations: 1 } },
        { id: 'ship', command: publish },
      ],
    });
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const located = issues
      .filter(i => i.level === 'error' && (i.field === 'command' || i.field === 'loop.command'))
      .map(({ nodeId, field }) => [nodeId, field]);
    expect(located).toEqual([
      ['repeat', 'loop.command'],
      ['ship', 'command'],
    ]);
  });

  test('an unreadable home command folder is an error, not a missing command', async () => {
    await createCommandFile('plan');
    // A file where the folder should be cannot be listed.
    await writeFile(join(tmpHomeDir, 'commands'), 'not a folder');
    const workflow = makeWorkflow('test', [
      { id: 'step', kind: 'agent', source: { kind: 'command', name: 'plna' } } as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const errors = issues.filter(i => i.level === 'error' && i.field === 'command');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ nodeId: 'step' });
    expect(errors[0]?.suggestions).toBeUndefined();
  });

  test('suggests similar command names', async () => {
    await createCommandFile('assist');
    const workflow = makeWorkflow('test', [
      { id: 'step1', kind: 'agent', source: { kind: 'command', name: 'asist' } } as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      sourceRoots: noDefaults(),
    });
    const errors = issues.filter(i => i.level === 'error' && i.field === 'command');
    expect(errors).toHaveLength(1);
    expect(errors[0].suggestions).toContain('assist');
  });

  test('error for invalid command name', async () => {
    const workflow = makeWorkflow('test', [
      { id: 'step1', kind: 'agent', source: { kind: 'command', name: '../escape' } } as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const errors = issues.filter(i => i.level === 'error' && i.field === 'command');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('Invalid command name');
  });

  test('validates a command inside its owning packaged workflow', async () => {
    const commandsDir = join(tmpDir, '.archon', 'workflows', 'team-pack', 'release', 'commands');
    await mkdir(commandsDir, { recursive: true });
    await writeFile(join(commandsDir, 'prepare.md'), '# Prepare');
    const command = formatPackagedResourceReference(
      { source: 'project', pack: 'team-pack', workflow: 'release' },
      'prepare'
    );
    const workflow = makeWorkflow('test', [
      { id: 'step1', kind: 'agent', source: { kind: 'command', name: command } } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(issue => issue.field === 'command')).toEqual([]);
    expect(issues.filter(issue => issue.level === 'error').map(issue => issue.field)).toEqual([
      'provider',
    ]);
  });

  test('rejects a directory masquerading as a packaged command file', async () => {
    const commandsDir = join(tmpDir, '.archon', 'workflows', 'team-pack', 'release', 'commands');
    await mkdir(join(commandsDir, 'prepare.md'), { recursive: true });
    const command = formatPackagedResourceReference(
      { source: 'project', pack: 'team-pack', workflow: 'release' },
      'prepare'
    );
    const workflow = makeWorkflow('test', [
      { id: 'step1', kind: 'agent', source: { kind: 'command', name: command } } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.some(issue => issue.level === 'error' && issue.field === 'command')).toBe(true);
  });
});

// =============================================================================
// validateWorkflowResources — bundled sub-run target check (#2470)
// =============================================================================

describe('validateWorkflowResources — bundled workflow: target check', () => {
  test('project workflow with a workflow: node to a non-existent name is NOT checked (runtime-resolved)', async () => {
    const workflow = makeWorkflow('test', [
      { id: 'sub', kind: 'workflow', workflow: 'definitely-not-a-bundled-workflow' } as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'project',
    });
    expect(issues.some(i => i.field === 'workflow')).toBe(false);
  });
});

describe('workflowTargetIssues', () => {
  const starting = (name: string, ...targets: string[]): ResolvedWorkflow =>
    makeTestResolvedWorkflow({
      name,
      nodes: targets.map(target => ({ id: `run-${target}`, workflow: target })),
    });
  const messages = (...workflows: ResolvedWorkflow[]): Record<string, string[]> =>
    Object.fromEntries(
      [...workflowTargetIssues(workflows, [])].map(([name, issues]) => [
        name,
        issues.map(issue => `${issue.level} ${issue.nodeId}: ${issue.message}`),
      ])
    );

  test('names the path by which a workflow starts itself', () => {
    expect(messages(starting('self', 'self'))).toEqual({
      self: ["error run-self: starts itself through workflow: 'self' -> 'self'"],
    });
    expect(messages(starting('a', 'b'), starting('b', 'a'))).toEqual({
      a: ["error run-b: starts itself through workflow: 'a' -> 'b' -> 'a'"],
      b: ["error run-a: starts itself through workflow: 'b' -> 'a' -> 'b'"],
    });
  });

  test('does not report a workflow that only leads into a cycle, or a target that does not exist', () => {
    expect(Object.keys(messages(starting('entry', 'a', 'unwritten'), starting('a', 'a')))).toEqual([
      'a',
    ]);
  });
});

describe('validateWorkflowResources — variables in a wait question', () => {
  test('warns about each variable a question or a label keeps literal, and no other text', async () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'asks',
      nodes: [
        { id: 'BASE_BRANCH', bash: 'echo main' },
        {
          id: 'ask',
          depends_on: ['BASE_BRANCH'],
          wait: {
            attention:
              'Run $WORKFLOW_ID, files $ARTIFACTS_DIR and $STATE_DIR, onto $BASE_BRANCH.output for $ARGUMENTS? $DOCS_DIRECTORY',
            labels: { branch: '$BASE_BRANCH' },
          },
        },
        { id: 'signal', wait: { event: 'done:$BASE_BRANCH', deadline_ms: 1000 } },
      ],
    });
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(
      issues.map(({ level, nodeId, field, message }) => [
        level,
        nodeId,
        field,
        message.split(' ')[0],
      ])
    ).toEqual([
      ['warning', 'ask', 'wait.attention', '$ARGUMENTS'],
      ['warning', 'ask', 'wait.labels', '$BASE_BRANCH'],
    ]);
  });
});

// =============================================================================
// validateWorkflowResources — portable model refs
// =============================================================================

describe('validateWorkflowResources — portable model refs', () => {
  test('bundled workflow rejects top-level @custom model ref', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow(
      'test',
      [{ id: 'step1', kind: 'agent', source: { kind: 'command', name: 'my-command' } } as DagNode],
      undefined,
      {
        model: '@custom',
      }
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'bundled',
    });

    expect(issues.some(i => i.field === 'model' && i.message.includes('@custom'))).toBe(true);
  });

  test('global workflow rejects node @custom model ref', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow('test', [
      {
        id: 'step1',
        kind: 'agent',
        source: { kind: 'command', name: 'my-command' },
        model: '@custom',
      } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'global',
    });

    expect(issues.some(i => i.nodeId === 'step1' && i.field === 'model')).toBe(true);
  });

  test('project workflow allows configured @custom model refs', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow('test', [
      {
        id: 'step1',
        kind: 'agent',
        source: { kind: 'command', name: 'my-command' },
        model: '@custom',
      } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'project',
      aliases: {
        '@custom': { provider: 'claude', model: 'sonnet' },
      },
    });

    expect(issues.some(i => i.field === 'model')).toBe(false);
  });

  test('rejects invalid tier config during workflow validation', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow(
      'test',
      [{ id: 'step1', kind: 'agent', source: { kind: 'command', name: 'my-command' } } as DagNode],
      undefined,
      {
        model: 'tiny',
      }
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'project',
      tiers: {
        tiny: { provider: 'claude', model: 'sonnet' },
      } as never,
    });

    expect(issues.some(i => i.field === 'model' && i.message.includes("Tier name 'tiny'"))).toBe(
      true
    );
  });

  test('bundled workflow accepts tiers and literal models with a configured default', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'command', name: 'my-command' },
          model: 'small',
        } as DagNode,
        {
          id: 'step2',
          kind: 'agent',
          source: { kind: 'command', name: 'my-command' },
          model: 'gpt-5.5',
        } as DagNode,
      ],
      undefined,
      {
        model: 'large',
      }
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'bundled',
      assistant: 'codex',
    });

    expect(issues.some(i => i.field === 'model')).toBe(false);
  });

  test('bundled workflow accepts a model preference list that ends in a tier', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'command', name: 'my-command' },
          model: ['@review-seams', '@reviewer', 'medium'],
        } as DagNode,
      ],
      undefined,
      {
        model: ['@implementer', 'large'],
      }
    );

    // No alias configured anywhere: the list lands on its tier, so it is portable.
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'bundled',
      assistant: 'claude',
    });

    expect(issues.some(i => i.field === 'model')).toBe(false);
  });

  test('a preference list must resolve without its aliases, even when one is configured', async () => {
    await createCommandFile('my-command');
    const workflow = makeWorkflow('test', [
      {
        id: 'step1',
        kind: 'agent',
        source: { kind: 'command', name: 'my-command' },
        model: ['@reviewer', 'medium'],
      } as DagNode,
    ]);

    // '@reviewer' resolves here, but with no default assistant the final tier cannot,
    // so an install without the alias would fail this node.
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'project',
      aliases: { '@reviewer': { provider: 'claude', model: 'sonnet' } },
    });

    expect(issues.some(i => i.nodeId === 'step1' && i.field === 'model')).toBe(true);
  });
});

// =============================================================================
// validateWorkflowResources — loop.command (mirrors command-node coverage)
// =============================================================================

describe('validateWorkflowResources — loop.command', () => {
  // Helper: build a loop node carrying `loop.command`. We bypass the parser via
  // `as DagNode` for parity with the command-node tests above, which lets the
  // validator branch be exercised directly even for inputs the schema would
  // reject (e.g. an unsafe `loop.command` name).
  function makeLoopCommandNode(id: string, loopCommand: string): DagNode {
    return {
      id,
      kind: 'loop',
      loop: {
        command: loopCommand,
        until_bash: 'true',
        max_iterations: 5,
        fresh_context: false,
      },
    } as unknown as DagNode;
  }

  // --- Home-scoped resolution: mirrors the equivalent command-node test path.
  // Uses the same ARCHON_HOME swap as the existing home-scope block so the
  // walks of repo / home / bundled all see the temp dirs.
  describe('home-scoped loop.command', () => {
    let homeDir: string;
    const originalArchonHome = process.env.ARCHON_HOME;
    const originalArchonDocker = process.env.ARCHON_DOCKER;

    beforeEach(async () => {
      homeDir = await mkdtemp(join(tmpdir(), 'validator-loop-home-'));
      process.env.ARCHON_HOME = homeDir;
      delete process.env.ARCHON_DOCKER;
    });

    afterEach(async () => {
      await rm(homeDir, { recursive: true, force: true });
      if (originalArchonHome === undefined) {
        delete process.env.ARCHON_HOME;
      } else {
        process.env.ARCHON_HOME = originalArchonHome;
      }
      if (originalArchonDocker === undefined) {
        delete process.env.ARCHON_DOCKER;
      } else {
        process.env.ARCHON_DOCKER = originalArchonDocker;
      }
    });

    async function createHomeCommand(name: string, content = '# Home helper'): Promise<void> {
      const dir = join(homeDir, 'commands');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${name}.md`), content);
    }

    test('resolves a loop.command placed under ~/.archon/commands/', async () => {
      await createHomeCommand('only-in-home-loop');
      const workflow = makeWorkflow('test', [makeLoopCommandNode('step1', 'only-in-home-loop')]);
      const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
        sourceRoots: noDefaults(),
      });
      const errors = issues.filter(i => i.level === 'error');
      expect(errors.filter(error => error.field === 'loop.command')).toEqual([]);
      expect(errors.map(error => error.field)).toEqual(['provider']);
    });
  });
});

// =============================================================================
// validateWorkflowResources — MCP validation
// =============================================================================

describe('validateWorkflowResources — MCP validation', () => {
  async function homeMcpWorkflow(declaration = 'servers.json') {
    const yamlDir = join(tmpHomeDir, 'workflows', 'nested');
    await mkdir(yamlDir, { recursive: true });
    await writeFile(
      join(yamlDir, 'home.yaml'),
      `name: home-mcp
description: Portable home MCP
nodes:
  - id: check
    prompt: Check
    mcp: ${declaration}
`
    );
    await writeFile(join(yamlDir, 'servers.json'), '{"homeServer":{"command":"example"}}');
    const catalog = await discoverWorkflows(tmpDir, {
      loadDefaults: false,
    });
    expect(catalog.errors).toEqual([]);
    const entry = catalog.workflows.find(entry => entry.workflow.name === 'home-mcp');
    expect(entry?.source).toBe('global');
    if (!entry) throw new Error('Home workflow was not discovered');
    return { workflow: entry.workflow, yamlDir };
  }

  test('nested home YAML resolves adjacent MCP config against another checkout', async () => {
    const { workflow } = await homeMcpWorkflow();
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(issue => issue.field === 'mcp')).toEqual([]);
  });

  test.each(['servers.json', '{ path: servers.json, optional: true }'])(
    'home declaration %s rejects broken checkout config instead of falling back',
    async declaration => {
      const { workflow } = await homeMcpWorkflow(declaration);
      await writeFile(join(tmpDir, 'servers.json'), '{broken');
      const issues = (await validateWorkflowResources(workflow, tmpDir, providerRegistry)).filter(
        i => i.field === 'mcp'
      );
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain('not valid JSON');
    }
  );

  test.each([false, true])(
    'home missing config lists both candidates unless optional: %s',
    async optional => {
      const { workflow, yamlDir } = await homeMcpWorkflow(
        optional ? '{ path: servers.json, optional: true }' : 'servers.json'
      );
      await rm(join(yamlDir, 'servers.json'));
      const issues = (await validateWorkflowResources(workflow, tmpDir, providerRegistry)).filter(
        i => i.field === 'mcp'
      );
      if (optional) expect(issues).toEqual([]);
      else {
        expect(issues).toHaveLength(1);
        expect(issues[0].message).toBe(
          `MCP config file not found: 'servers.json'. Tried: ${join(tmpDir, 'servers.json')}, ${join(yamlDir, 'servers.json')}`
        );
      }
    }
  );

  test('unreadable home config is a read error, including for optional declarations', async () => {
    const { workflow, yamlDir } = await homeMcpWorkflow('{ path: servers.json, optional: true }');
    await rm(join(yamlDir, 'servers.json'));
    await mkdir(join(yamlDir, 'servers.json'));
    const issues = (await validateWorkflowResources(workflow, tmpDir, providerRegistry)).filter(
      i => i.field === 'mcp'
    );
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain('Failed to read MCP config file');
    expect(issues[0].message).toContain(join(yamlDir, 'servers.json'));
  });

  test('error when MCP config file is missing', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'step1',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'do stuff' },
        mcp: 'missing.json',
      } as unknown as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.some(i => i.field === 'mcp' && i.level === 'error')).toBe(true);
  });

  test("a config the provider refuses is an error with the provider's reason", async () => {
    for (const [content, reason] of [
      ['{"figma": "npx figma"}', 'MCP server "figma" must be a JSON object'],
      [
        '{"figma": {"command": "npx", "env": {"PORT": 3000}}}',
        'MCP config figma.env.PORT must be a string',
      ],
      [
        '{"figma": {"url": "https://example.test", "headers": {"X-Retries": 3}}}',
        'MCP config figma.headers.X-Retries must be a string',
      ],
    ]) {
      const mcpPath = join(tmpDir, 'servers.json');
      await writeFile(mcpPath, content);
      const workflow = makeWorkflow('test', [
        dagNodeSchema.parse({ id: 'step1', prompt: 'do stuff', mcp: mcpPath }),
      ]);
      const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

      expect(issues.filter(i => i.field === 'mcp')).toEqual([
        expect.objectContaining({ level: 'error', message: expect.stringContaining(reason) }),
      ]);
      await expect(loadMcpConfig(mcpPath, tmpDir, {})).rejects.toThrow(reason);
    }
  });

  test('MCP on a provider without the capability is an error', async () => {
    const mcpPath = join(tmpDir, 'good.json');
    await writeFile(mcpPath, '{"server": {"command": "npx"}}');
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do stuff' },
          mcp: mcpPath,
        } as unknown as DagNode,
      ],
      'pi'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const error = issues.find(i => i.field === 'mcp' && i.level === 'error');
    expect(error?.message).toContain("(provider 'pi') names mcp");
  });

  test('a bundled optional MCP declaration with no file on a provider without MCP is clean', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do stuff' },
          mcp: { path: '.archon/mcp/absent.json', optional: true },
        } as DagNode,
      ],
      'pi'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      workflowSource: 'bundled',
    });
    expect(issues.filter(i => i.field === 'mcp')).toEqual([]);

    // A present file the provider would refuse is withheld the same way: Pi never reads it.
    const mcpPath = join(tmpDir, 'bad.json');
    await writeFile(mcpPath, '{bad json');
    const withFile = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do stuff' },
          mcp: { path: mcpPath, optional: true },
        } as DagNode,
      ],
      'pi'
    );
    const fileIssues = await validateWorkflowResources(withFile, tmpDir, providerRegistry);
    expect(fileIssues.filter(i => i.field === 'mcp')).toEqual([]);
  });

  test('a loop_group mcp file is not checked; the run never loads it', async () => {
    const mcpPath = join(tmpDir, 'bad.json');
    await writeFile(mcpPath, '{"tool": {"command": "npx", "env": {"PORT": 3000}}}');
    const workflow = makeWorkflow('test', [
      dagNodeSchema.parse({
        id: 'group',
        mcp: mcpPath,
        loop_group: {
          until_bash: 'true',
          max_iterations: 1,
          nodes: [{ id: 'body', prompt: 'p', mcp: mcpPath }],
        },
      }),
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.field === 'mcp').map(i => i.nodeId)).toEqual(['body']);
  });
});

// =============================================================================
// validateCommand
// =============================================================================

describe('validateCommand', () => {
  test('error for empty command file', async () => {
    await createCommandFile('empty-cmd', '   \n  ');
    const result = await validateCommand('empty-cmd', noDefaults());
    expect(result.valid).toBe(false);
    expect(result.issues[0].field).toBe('content');
  });

  test('error for a command file that names a variable Archon no longer fills', async () => {
    await createCommandFile('fix', 'Fix this: $CONTEXT');
    const { issues } = await validateCommand('fix', noDefaults());
    expect(issues).toEqual([
      {
        level: 'error',
        field: 'content',
        message:
          "Command 'fix' names '$CONTEXT', which Archon no longer fills; declare a workflow input and use '$INPUTS.<name>' instead",
      },
    ]);
  });

  test('error for invalid command name', async () => {
    const result = await validateCommand('../escape', noDefaults());
    expect(result.valid).toBe(false);
    expect(result.issues[0].field).toBe('name');
  });

  test('error for missing command with suggestions', async () => {
    await createCommandFile('assist');
    const result = await validateCommand('asist', noDefaults());
    expect(result.valid).toBe(false);
    expect(result.issues[0].suggestions).toContain('assist');
  });
});

// =============================================================================
// discoverAvailableCommands
// =============================================================================

describe('discoverAvailableCommands', () => {
  test('returns sorted list', async () => {
    await createCommandFile('zebra');
    await createCommandFile('alpha');
    const commands = await discoverAvailableCommands(noDefaults());
    expect(commands).toEqual(['alpha', 'zebra']);
  });

  test.skipIf(process.platform === 'win32')('finds symlinked project commands', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), 'validator-command-source-'));
    try {
      await writeFile(join(sourceDir, 'linked.md'), '# Linked command');
      const commandsDir = join(tmpDir, '.archon', 'commands');
      await mkdir(commandsDir, { recursive: true });
      await fsSymlink(join(sourceDir, 'linked.md'), join(commandsDir, 'linked.md'));

      const commands = await discoverAvailableCommands(noDefaults());

      expect(commands).toContain('linked');
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  });

  test('load_default_commands: false suppresses bundled commands', async () => {
    const bundled = formatPackagedResourceReference(
      { source: 'bundled', pack: 'fake', workflow: 'review' },
      'check'
    );
    const withDefaults = await validateCommand(
      bundled,
      liveSourceRoots(tmpDir, DEFAULT_WORKFLOW_SOURCE_CONFIG)
    );
    const without = await validateCommand(bundled, noDefaults());
    expect(withDefaults.valid).toBe(true);
    expect(without.valid).toBe(false);
  });

  // --- Home-scoped commands (~/.archon/commands/) — new capability
  describe('home-scoped commands', () => {
    async function createHomeCommand(name: string, content = '# Home helper'): Promise<void> {
      const dir = join(tmpHomeDir, 'commands');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${name}.md`), content);
    }

    test('resolveCommand (via validateCommand) finds home-scoped commands when repo has none', async () => {
      await createHomeCommand('only-in-home');
      const result = await validateCommand('only-in-home', noDefaults());
      expect(result.valid).toBe(true);
    });

    test('repo command overrides home command with the same name', async () => {
      // The home copy is empty, so the result is valid only when the repo copy wins.
      await createHomeCommand('shared', '');
      await createCommandFile('shared', '# Repo version');
      const result = await validateCommand('shared', noDefaults());
      expect(result.valid).toBe(true);
    });
  });
});

// =============================================================================
// validateWorkflowResources — script nodes
// =============================================================================

describe('validateWorkflowResources — script nodes', () => {
  test('error when named bun script file does not exist', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'step1',
        kind: 'exec',
        script: 'nonexistent-script',
        runtime: 'bun',
      } as unknown as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const errors = issues.filter(i => i.level === 'error' && i.field === 'script');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("Named script 'nonexistent-script' not found");
    expect(errors[0].nodeId).toBe('step1');
  });

  test("error when the declared runtime is not the named script file's", async () => {
    const scriptsDir = join(tmpDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), 'console.log("ok")');
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [{ id: 'run', script: 'check', runtime: 'uv' }],
    });
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.level === 'error' && i.field === 'script')).toEqual([
      expect.objectContaining({
        nodeId: 'run',
        // A runtime conflict, not a missing file: it names the file and both runtimes.
        message: expect.stringMatching(/'uv'.*check\.ts.*'bun'/),
      }),
    ]);
  });

  const toolFor = (script: string) => ({
    description: 'Check',
    script,
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    output_schema: { type: 'object', properties: {} },
  });

  test('a duplicate name the node does not select is not an issue, as at run', async () => {
    const scriptsDir = join(tmpDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), 'console.log("ok")');
    await writeFile(join(scriptsDir, 'unrelated.ts'), '');
    await writeFile(join(scriptsDir, 'unrelated.py'), '');
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [
        { id: 'run', script: 'check', runtime: 'bun' },
        { id: 'ask', prompt: 'Use check', provider: 'claude', tools: { check: toolFor('check') } },
      ],
    });
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.level === 'error')).toEqual([]);
  });

  test.each([
    ['script node', { id: 'run', script: 'check', runtime: 'bun' }],
    [
      'agent tool',
      { id: 'ask', prompt: 'Use check', provider: 'claude', tools: { check: toolFor('check') } },
    ],
  ])('a duplicate of the selected name fails validation (%s)', async (_kind, node) => {
    const scriptsDir = join(tmpDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), '');
    await writeFile(join(scriptsDir, 'check.py'), '');
    const workflow = makeTestResolvedWorkflow({ name: 'test', nodes: [node] });
    await expect(validateWorkflowResources(workflow, tmpDir, providerRegistry)).rejects.toThrow();
  });

  test('an agent tool whose script does not exist is an error', async () => {
    const scriptsDir = join(tmpDir, '.archon', 'scripts');
    await mkdir(scriptsDir, { recursive: true });
    await writeFile(join(scriptsDir, 'check.ts'), '');
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [
        { id: 'run', script: 'check', runtime: 'bun' },
        { id: 'ask', prompt: 'Use it', provider: 'claude', tools: { gone: toolFor('missing') } },
      ],
    });
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.level === 'error')).toEqual([
      expect.objectContaining({ nodeId: 'ask', field: 'tools.gone.script' }),
    ]);
  });

  test('pack modules are not targets while an existing _shared workflow keeps its scripts', async () => {
    const packDir = join(tmpDir, '.archon', 'workflows', 'team-pack');
    await mkdir(join(packDir, '.shared'), { recursive: true });
    await mkdir(join(packDir, '_shared', 'scripts'), { recursive: true });
    await writeFile(join(packDir, '.shared', 'helper.ts'), 'export const value = 1;');
    await writeFile(join(packDir, '_shared', 'scripts', 'existing.ts'), 'console.log(1);');
    for (const [owner, name, expectedErrors] of [
      ['release', 'helper', 1],
      ['_shared', 'existing', 0],
    ] as const) {
      const script = formatPackagedResourceReference(
        { source: 'project', pack: 'team-pack', workflow: owner },
        name
      );
      const workflow = makeTestResolvedWorkflow({
        name: 'test',
        nodes: [{ id: 'run', script, runtime: 'bun' }],
      });
      const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
      expect(
        issues.filter(issue => issue.level === 'error' && issue.field === 'script')
      ).toHaveLength(expectedErrors);
    }
  });
  test("the runtime warning follows the PATH the project's env gives a run", async () => {
    const binDir = join(tmpDir, 'bin');
    // Windows finds a command by its extension, POSIX by its mode bit.
    const bunStub = join(binDir, process.platform === 'win32' ? 'bun.exe' : 'bun');
    await mkdir(binDir);
    await writeFile(bunStub, '#!/bin/sh\nexit 0\n');
    await chmod(bunStub, 0o755);
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [{ id: 'run', script: 'console.log(1)', runtime: 'bun' }],
    });
    const runtimeIssues = async (PATH: string) =>
      (await validateWorkflowResources(workflow, tmpDir, providerRegistry, { env: { PATH } }))
        .filter(issue => issue.field === 'runtime')
        .map(issue => issue.message);
    expect(await runtimeIssues('')).toEqual(["Runtime 'bun' is not available on PATH"]);
    expect(await runtimeIssues(binDir)).toEqual([]);
  });
});

describe('workflowTargetIssues: a child start that would be refused', () => {
  const child = makeTestResolvedWorkflow({
    name: 'fix',
    inputs: { task: { required: true, from: 'message' } },
  });
  test.each([
    [{}, true],
    [{ input: '  ' }, true],
    [{ with: { task: ' ' } }, true],
    [{ input: '$plan.output' }, false],
    [{ with: { task: '$plan.output' } }, false],
    [{ fan_out: { items: '$plan.output' } }, false],
    [{ fan_out: { items: '$plan.output', as: 'task' } }, false],
    [{ workflow: 'not-found' }, false],
  ])('a child that needs a message, started with %p, is a warning: %p', (fields, warned) => {
    const node = dagNodeSchema.parse({ id: 'sub', workflow: 'fix', ...fields });
    const issues =
      workflowTargetIssues([makeWorkflow('parent', [node]), child], []).get('parent') ?? [];
    expect(issues).toEqual(
      warned
        ? [
            expect.objectContaining({
              level: 'warning',
              nodeId: 'sub',
              message: expect.stringContaining("Workflow 'fix' needs a message."),
            }),
          ]
        : []
    );
  });

  test.each([
    [{ with: { version: 1.1 } }, ['error']],
    [{ with: { version: '1.10' } }, []],
    [{ with: { version: '$plan.output' } }, []],
    [{ fan_out: { items: '$plan.output', as: 'version' } }, []],
  ])('a pack setting of the child, given by %p, is reported as %p', (fields, levels) => {
    const packed = makeWorkflow('packed', [dagNodeSchema.parse({ id: 'a', bash: 'true' })], '', {
      inputs: { version: {} },
      pack: {
        key: 'kit',
        source: 'project',
        workflow: 'packed',
        // Excludes the text of a reference, which must not be what is checked.
        settings: { version: { type: 'enum', values: ['1.10'] } },
      },
    });
    const node = dagNodeSchema.parse({ id: 'sub', workflow: 'packed', ...fields });
    const issues = workflowTargetIssues([makeWorkflow('parent', [node]), packed], []);
    expect((issues.get('parent') ?? []).map(issue => String(issue.level))).toEqual(levels);
  });

  const loadError = {
    filename: 'fix.yaml',
    workflowName: 'fix',
    error: "Node 'a' depends_on unknown node 'nope'",
    errorType: 'validation_error' as const,
  };
  test.each([
    ['did not load', 'fix', [], true],
    ['no file provides', 'not-found', [], false],
    ['loads beside a broken copy', 'fix', [makeTestResolvedWorkflow({ name: 'fix' })], false],
  ])('a child that %s', (_case, target, loaded, warned) => {
    const node = dagNodeSchema.parse({ id: 'sub', workflow: target });
    const issues = workflowTargetIssues([makeWorkflow('parent', [node]), ...loaded], [loadError]);
    expect(issues.get('parent') ?? []).toEqual(
      warned
        ? [
            expect.objectContaining({
              level: 'warning',
              nodeId: 'sub',
              message: expect.stringContaining(loadError.error),
            }),
          ]
        : []
    );
  });
});

describe('scriptRuntimesOf', () => {
  test('collects each runtime once, through loop_group bodies, and skips bash', () => {
    const workflow = makeTestResolvedWorkflow({
      name: 'test',
      nodes: [
        { id: 'a', script: 'console.log(1)', runtime: 'bun' },
        { id: 'b', script: 'console.log(2)', runtime: 'bun' },
        { id: 'sh', bash: 'echo hi' },
        {
          id: 'group',
          loop_group: {
            until_bash: 'true',
            max_iterations: 1,
            nodes: [{ id: 'py', script: 'print(1)', runtime: 'uv' }],
          },
        },
      ],
    });
    expect([...scriptRuntimesOf(workflow)]).toEqual(['bun', 'uv']);
    expect(
      scriptRuntimesOf(
        makeTestResolvedWorkflow({ name: 'bash', nodes: [{ id: 'sh', bash: 'echo' }] })
      ).size
    ).toBe(0);
  });
});

// =============================================================================
// validateWorkflowResources — inline agents capability
// =============================================================================

describe('validateWorkflowResources — agents capability', () => {
  const agentsField = {
    'brief-gen': { description: 'd', prompt: 'p' },
  };

  test('fails when provider does not support inline agents (codex)', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'p' },
          agents: agentsField,
        } as unknown as DagNode,
      ],
      'codex'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const error = issues.find(i => i.level === 'error' && i.field === 'agents');
    expect(error).toBeDefined();
    expect(error!.message).toContain("Node 'step1' (provider 'codex') names agents");
  });
});

// =============================================================================
// validateWorkflowResources — tool restrictions capability
// =============================================================================

describe('validateWorkflowResources — tool restrictions capability', () => {
  const nodeWith = (fields: Pick<AgentNode, 'allowed_tools' | 'denied_tools'>): AgentNode => ({
    id: 'step1',
    kind: 'agent',
    source: { kind: 'inline', prompt: 'p' },
    ...fields,
  });

  test('fails when the provider cannot apply a tool restriction (codex)', async () => {
    const workflow = makeWorkflow('test', [nodeWith({ allowed_tools: ['Read'] })], 'codex');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const error = issues.find(i => i.level === 'error' && i.field === 'allowed_tools/denied_tools');
    expect(error).toBeDefined();
    expect(error!.message).toContain(
      "Node 'step1' (provider 'codex') names allowed_tools/denied_tools"
    );
  });

  test('fails on denied_tools alone', async () => {
    const workflow = makeWorkflow('test', [nodeWith({ denied_tools: ['Bash'] })], 'codex');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(
      issues.find(i => i.level === 'error' && i.field === 'allowed_tools/denied_tools')
    ).toBeDefined();
  });

  test('no tool-restriction issue when the provider applies them (claude)', async () => {
    const workflow = makeWorkflow('test', [nodeWith({ allowed_tools: ['Read'] })], 'claude');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.find(i => i.field === 'allowed_tools/denied_tools')).toBeUndefined();
  });
});

// =============================================================================
// validateWorkflowResources — tool-name validation (#2084)
// =============================================================================

describe('validateWorkflowResources — tool-name validation', () => {
  function nodeWithTools(tools: { allowed_tools?: string[]; denied_tools?: string[] }): DagNode {
    return {
      id: 'step1',
      kind: 'agent',
      source: { kind: 'inline', prompt: 'p' },
      ...tools,
    } as unknown as DagNode;
  }

  const isToolNameWarning = (field: string) => (i: { level: string; field: string }) =>
    i.level === 'warning' && i.field === field;

  test('warns on unknown tool name with did-you-mean suggestion', async () => {
    const workflow = makeWorkflow('test', [nodeWithTools({ allowed_tools: ['Bsh'] })], 'claude');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const warning = issues.find(isToolNameWarning('allowed_tools'));
    expect(warning).toBeDefined();
    expect(warning!.message).toContain("Unknown tool 'Bsh'");
    expect(warning!.message).toContain('silently ignored');
    expect(warning!.suggestions).toContain('Bash');
    // The warning is advisory: the workflow still validates.
    expect(makeWorkflowResult('test', issues).valid).toBe(true);
  });

  test('no warning for valid built-in tool names', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        nodeWithTools({
          allowed_tools: ['Read', 'Glob', 'Grep', 'WebSearch'],
          denied_tools: ['Write', 'Edit', 'Bash', 'Agent'],
        }),
      ],
      'claude'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.find(isToolNameWarning('allowed_tools'))).toBeUndefined();
    expect(issues.find(isToolNameWarning('denied_tools'))).toBeUndefined();
  });

  test('no warning for MCP tool names and wildcards', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        nodeWithTools({
          allowed_tools: ['mcp__github__create_issue', 'mcp__server__*', 'mcp__server'],
        }),
      ],
      'claude'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.find(isToolNameWarning('allowed_tools'))).toBeUndefined();
  });

  test('validates the base name of permission-rule specifiers', async () => {
    const workflow = makeWorkflow(
      'test',
      [nodeWithTools({ allowed_tools: ['Bash(git:*)', 'Bsh(git:*)'] })],
      'claude'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const warnings = issues.filter(isToolNameWarning('allowed_tools'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain("Unknown tool 'Bsh'");
  });

  test('no warning when provider declares no tool vocabulary (pi)', async () => {
    const workflow = makeWorkflow('test', [nodeWithTools({ denied_tools: ['Task'] })], 'pi');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.find(isToolNameWarning('denied_tools'))).toBeUndefined();
    // pi supports tool restrictions, so the capability warning must not fire either
    expect(issues.find(isToolNameWarning('allowed_tools/denied_tools'))).toBeUndefined();
  });
});

// =============================================================================
// validateWorkflowResources — bash output-ref lint
// =============================================================================

describe('validateWorkflowResources — bash output-ref lint', () => {
  const bashIssues = async (script: string) =>
    (
      await validateWorkflowResources(
        makeWorkflow('test', [{ id: 'check', kind: 'exec', runtime: 'sh', script }]),
        tmpDir,
        providerRegistry
      )
    ).filter(i => i.field === 'bash');

  // Each case is a distinct branch of the shell scanner.
  test.each([
    'echo $emit.output',
    'printf "%s" $emit.output.status',
    'echo $(cat $emit.output)',
    '[ -n $emit.output ]',
    '[[ $LOOP_PREV.emit.output.status = ok ]]',
    'cat > $emit.output',
    'echo value=$emit.output',
    'value=prefix$emit.output',
    'value=$emit.output/suffix',
    'echo \\;value=$emit.output',
    'echo "literal <<EOF"\necho $emit.output',
    'echo value=#$emit.output',
    'echo $((1 << MASK))\necho $emit.output',
    '(( flags << SHIFT ))\necho $emit.output',
  ])('warns on unsafe shell position: %s', async script => {
    const workflow = makeWorkflow('test', [{ id: 'check', kind: 'exec', runtime: 'sh', script }]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const warnings = issues.filter(i => i.field === 'bash');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].level).toBe('warning');
    expect(warnings[0].message).toContain('bare');
    expect(makeWorkflowResult('test', issues).valid).toBe(true);
  });

  test.each([
    'status=$node.output.field\n[ "$status" = "ok" ] && echo pass',
    'value=$emit.output; printf "%s" "$value"',
    'export value=$emit.output.status',
    'local value=$LOOP_PREV.emit.output.status',
    'first=ok value=$emit.output',
    'export first=ok value=$emit.output',
    'first="two words" value=$emit.output',
    'local first="two words" value=$emit.output',
    'value=$emit.output>result',
    'value=$LOOP_PREV.emit.output.status<input',
    // Reduced from shipped workflows a whole-body quote scanner misreported: a mid-word
    // apostrophe opens nothing, and a quote left open on an earlier line stops there.
    '# gh\'s default resolution targets the parent.\nPR_NUMBER=$pr.output.number\necho "$PR_NUMBER"',
    'gh pr create --body "$(cat <<\'ARCHON_EOF\'\n$assess.output.reason\nARCHON_EOF\n)"',
    // A quote must open at line start, after `=` or after whitespace to count.
    "echo don't; result=$build.output.score",
    'echo "Build complete."; result=$build.output.score',
    "echo 'Build complete.'; result=$build.output.score",
  ])('accepts a safe reference: %s', async script => {
    expect(await bashIssues(script)).toHaveLength(0);
  });

  test.each([
    'status="$emit.output.status"\n[ "$status" = "ok" ] && echo pass',
    'echo "result: $emit.output.status"',
    "status='$emit.output.status'",
  ])('warns on a quoted reference: %s', async script => {
    const warnings = await bashIssues(script);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ level: 'warning', nodeId: 'check' });
    expect(warnings[0].message).toContain('wrapping');
  });

  test.each([
    'cat <<EOF\n$emit.output\nEOF',
    'cat <<\'EOF\'\n"$emit.output"\nEOF',
    'cat <<-EOF\n\t$emit.output\n\tEOF',
    'cat <<\\EOF\n$emit.output\nEOF',
  ])('ignores heredoc contents and resumes checking after the delimiter', async script => {
    const workflow = makeWorkflow('test', [{ id: 'check', kind: 'exec', runtime: 'sh', script }]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.field === 'bash')).toHaveLength(0);

    const continued = makeWorkflow('test', [
      { id: 'check', kind: 'exec', runtime: 'sh', script: `${script}\necho $emit.output` },
    ]);
    const continuedIssues = await validateWorkflowResources(continued, tmpDir, providerRegistry);
    const warnings = continuedIssues.filter(i => i.field === 'bash');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].message).toContain('bare');
  });

  test('retains both warnings when a shell slot contains quoted and bare refs', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'check',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo "$emit.output"; echo $emit.output',
      },
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.field === 'bash').map(i => i.message)).toEqual([
      expect.stringContaining('bare'),
      expect.stringContaining('wrapping'),
    ]);
  });

  test('script nodes are exempt from the quoted-output lint', async () => {
    // A `bun` script is not shell source, so quoting a ref there is correct TypeScript.
    // Asserted across every field, not just `bash`: the lint selects fields by the
    // template walker's `shell` surface, and dropping that filter would report the
    // `script` slot (and prompts, and conditions) under their own field names.
    const workflow = makeWorkflow('test', [
      {
        id: 'check',
        kind: 'exec',
        script: 'const status = "$emit.output.status";\nconsole.log(status);',
        runtime: 'bun',
      } as unknown as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(i => i.message.includes('wrapping'))).toHaveLength(0);
  });

  test('warns on single-quoted output refs in loop and loop_group until_bash', async () => {
    // until_bash substitutes through the same pre-quoting path, so the single-quoted
    // form is as wrong there as in a bash body. The loop_group case uses the
    // $LOOP_PREV grammar, which the lint has to look for separately — a plain
    // $id.output pattern does not match it.
    const workflow = makeWorkflow('test', [
      {
        id: 'loop-single',
        prompt: 'produce output',
        kind: 'loop',
        loop: {
          until_bash: "status='$emit.output.status'",
        },
      } as unknown as DagNode,
      {
        id: 'group-single',
        kind: 'loop_group',
        loop_group: {
          until_bash: "status='$LOOP_PREV.probe.output.status'",
          max_iterations: 2,
          nodes: [{ id: 'probe', kind: 'exec', runtime: 'sh', script: 'echo pending' }],
        },
      } as unknown as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const warnings = issues.filter(i => i.level === 'warning');
    expect(warnings.map(warning => [warning.nodeId, warning.field])).toEqual([
      ['loop-single', 'loop.until_bash'],
      ['group-single', 'loop_group.until_bash'],
    ]);
  });

  test('warns on double-quoted output refs in top-level and nested loop_groups', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'outer',
        kind: 'loop_group',
        loop_group: {
          until_bash: 'test "$inner.output.state" = done',
          max_iterations: 2,
          nodes: [
            {
              id: 'inner',
              kind: 'loop_group',
              loop_group: {
                until_bash: 'test "$LOOP_PREV.probe.output.state" != "pending"',
                max_iterations: 2,
                nodes: [{ id: 'probe', kind: 'exec', runtime: 'sh', script: 'echo pending' }],
              },
            } as unknown as DagNode,
          ],
        },
      } as unknown as DagNode,
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const warnings = issues.filter(i => i.level === 'warning');
    // Every warning is listed, not just the ones on the expected field: a body node is
    // reached once through the validator's own flattening, so the lint must not also
    // walk into loop_group bodies and report `inner` a second time under a nested path.
    expect(warnings.map(warning => [warning.nodeId, warning.field])).toEqual([
      ['outer', 'loop_group.until_bash'],
      ['inner', 'loop_group.until_bash'],
    ]);
    expect(warnings.every(warning => warning.message.includes('wrapping'))).toBe(true);
  });
});

// =============================================================================
// validateWorkflowResources — skills search roots (#2178)
// =============================================================================

describe('validateWorkflowResources — skills search roots', () => {
  // The validator must accept skills anywhere the runtime resolver
  // (skillSearchRoots in @archon/paths/skills) would find them: .agents/skills/
  // and .claude/skills/, at both project (cwd) and user (HOME) level.
  let originalHome: string | undefined;
  let fakeHome: string;

  beforeEach(async () => {
    originalHome = process.env.HOME;
    // Point HOME at a temp dir so real user-level skills can't leak in.
    fakeHome = await mkdtemp(join(tmpdir(), 'validator-skills-home-'));
    process.env.HOME = fakeHome;
  });

  afterEach(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(fakeHome, { recursive: true, force: true });
  });

  async function stageSkill(
    base: string,
    subdir: '.agents' | '.claude',
    name: string
  ): Promise<void> {
    const dir = join(base, subdir, 'skills', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `# ${name}\n`);
  }

  function skillsWorkflow(skillName: string): ResolvedWorkflow {
    return makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do work' },
          skills: [skillName],
        } as unknown as DagNode,
      ],
      'claude'
    );
  }

  function missingSkillIssues(issues: Awaited<ReturnType<typeof validateWorkflowResources>>) {
    return issues.filter(i => i.field === 'skills' && i.message.includes('not found'));
  }

  test('Claude rejects a skill installed only under <cwd>/.agents/skills/', async () => {
    await stageSkill(tmpDir, '.agents', 'my-skill');
    const issues = await validateWorkflowResources(
      skillsWorkflow('my-skill'),
      tmpDir,
      providerRegistry
    );
    const missing = missingSkillIssues(issues);
    expect(missing).toHaveLength(1);
    expect(missing[0].level).toBe('error');
    expect(missing[0].message).toContain('installed elsewhere');
    expect(missing[0].hint).toContain(join(tmpDir, '.claude', 'skills'));
    expect(missing[0].hint).not.toContain('.agents');
  });

  test('a loop_group skill is not checked; its body nodes skills still are', async () => {
    await stageSkill(tmpDir, '.agents', 'my-skill');
    const workflow = makeWorkflow(
      'test',
      [
        dagNodeSchema.parse({
          id: 'group',
          skills: ['my-skill'],
          loop_group: {
            until_bash: 'true',
            max_iterations: 1,
            nodes: [{ id: 'body', prompt: 'p', skills: ['my-skill'] }],
          },
        }),
      ],
      'claude'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(
      issues.filter(i => i.field === 'skills').map(({ level, nodeId }) => ({ level, nodeId }))
    ).toEqual([{ level: 'error', nodeId: 'body' }]);
  });

  test('Claude accepts a skill under ~/.claude/skills/', async () => {
    await stageSkill(fakeHome, '.claude', 'home-skill');
    const issues = await validateWorkflowResources(
      skillsWorkflow('home-skill'),
      tmpDir,
      providerRegistry
    );
    expect(missingSkillIssues(issues)).toHaveLength(0);
    expect(issues).toContainEqual(
      expect.objectContaining({
        field: 'skills',
        level: 'warning',
        message: "Skill 'home-skill' is available only in a host user directory",
        hint: expect.stringContaining('Container runs'),
      })
    );
  });

  test('Claude accepts a user skill from the configured CLAUDE_CONFIG_DIR', async () => {
    const configDir = join(fakeHome, 'custom-claude-config');
    const skillDir = join(configDir, 'skills', 'custom-user-skill');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '# custom user skill\n');

    const issues = await validateWorkflowResources(
      skillsWorkflow('custom-user-skill'),
      tmpDir,
      providerRegistry,
      { env: { CLAUDE_CONFIG_DIR: configDir } }
    );

    expect(missingSkillIssues(issues)).toHaveLength(0);
  });

  test('Claude rejects a HOME skill when configured CLAUDE_CONFIG_DIR replaces user scope', async () => {
    await stageSkill(fakeHome, '.claude', 'home-only');
    const configDir = join(fakeHome, 'empty-custom-claude-config');

    const issues = await validateWorkflowResources(
      skillsWorkflow('home-only'),
      tmpDir,
      providerRegistry,
      { env: { CLAUDE_CONFIG_DIR: configDir } }
    );

    expect(missingSkillIssues(issues)).toHaveLength(1);
  });

  test('Claude warns, not errors, when the skill is on no root at all', async () => {
    // A name absent from every filesystem root may still be one of Claude's
    // built-in skills or a `plugin:skill` entry — neither lives under a skills
    // directory. Erroring here would make those undeclarable (PR #2535 review).
    const issues = await validateWorkflowResources(
      skillsWorkflow('nonexistent-skill'),
      tmpDir,
      providerRegistry
    );
    const missing = missingSkillIssues(issues);
    expect(missing).toHaveLength(1);
    expect(missing[0].level).toBe('warning');
    expect(missing[0].nodeId).toBe('step1');
    expect(missing[0].message).toContain("Skill 'nonexistent-skill' not found");
    expect(missing[0].hint).toContain(
      join(tmpDir, '.claude', 'skills', 'nonexistent-skill', 'SKILL.md')
    );
    expect(missing[0].hint).toContain('built-in');
  });

  test('Claude skill directory without SKILL.md still errors', async () => {
    // An empty directory is not a valid skill — the resolver requires SKILL.md.
    await mkdir(join(tmpDir, '.claude', 'skills', 'empty-skill'), { recursive: true });
    const issues = await validateWorkflowResources(
      skillsWorkflow('empty-skill'),
      tmpDir,
      providerRegistry
    );
    const missing = missingSkillIssues(issues);
    expect(missing).toHaveLength(1);
    expect(missing[0].level).toBe('error');
  });

  test('an optional skill that is absent is not an issue', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        dagNodeSchema.parse({
          id: 'step1',
          prompt: 'do work',
          skills: [{ name: 'playwright-cli', optional: true }],
        }),
      ],
      'claude'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(issue => issue.field === 'skills')).toEqual([]);
  });

  test('Codex accepts an optional-only skills list', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        dagNodeSchema.parse({
          id: 'step1',
          prompt: 'do work',
          skills: [{ name: 'playwright-cli', optional: true }],
        }),
      ],
      'codex'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues.filter(issue => issue.field === 'skills')).toEqual([]);
  });

  test('an optional skill installed outside the enabled roots is still an error', async () => {
    await stageSkill(tmpDir, '.agents', 'playwright-cli');
    const workflow = makeWorkflow(
      'test',
      [
        dagNodeSchema.parse({
          id: 'step1',
          prompt: 'do work',
          skills: [{ name: 'playwright-cli', optional: true }],
        }),
      ],
      'claude'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const missing = missingSkillIssues(issues);
    expect(missing).toHaveLength(1);
    expect(missing[0].level).toBe('error');
    expect(missing[0].message).toContain('installed elsewhere');
  });

  test('Codex rejects YAML skills without four-root validation', async () => {
    await stageSkill(tmpDir, '.claude', 'claude-only');
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do work' },
          skills: ['claude-only'],
        } as unknown as DagNode,
      ],
      'codex'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(missingSkillIssues(issues)).toHaveLength(0);
    const error = issues.find(issue => issue.level === 'error' && issue.field === 'skills');
    expect(error?.message).toContain("(provider 'codex') names skills");
    expect(error?.hint).toContain('$skill-name');
  });

  test('plugins on a provider without the capability is an error', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do work' },
          plugins: ['formatter@tools'],
        } as unknown as DagNode,
      ],
      'pi'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const error = issues.find(issue => issue.field === 'plugins');
    expect(error?.level).toBe('error');
    expect(error?.message).toContain("(provider 'pi') names plugins");
  });

  test('maxBudgetUsd on a provider without cost control is an error', async () => {
    const workflow = makeWorkflow(
      'test',
      [dagNodeSchema.parse({ id: 'step1', prompt: 'do work', maxBudgetUsd: 1 })],
      'codex'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    expect(issues).toEqual([
      expect.objectContaining({
        level: 'error',
        nodeId: 'step1',
        field: 'maxBudgetUsd',
        message: expect.stringContaining("(provider 'codex') names maxBudgetUsd"),
        hint: expect.stringContaining('budget.max_spend_usd'),
      }),
    ]);
  });

  test('uses a node model alias provider for Claude skill validation', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do work' },
          model: '@claude-node',
          skills: ['missing'],
        } as unknown as DagNode,
      ],
      'codex'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      aliases: { '@claude-node': { provider: 'claude', model: 'sonnet' } },
      assistant: 'codex',
    });

    const missing = missingSkillIssues(issues);
    expect(missing).toHaveLength(1);
    // Claude's declared roots prove the alias-resolved provider drove the
    // check, rather than the workflow-level 'codex' default.
    expect(missing[0].message).toContain(join(tmpDir, '.claude', 'skills'));
    expect(missing[0].message).not.toContain('.agents');
    expect(issues.some(issue => issue.message.includes("Provider 'codex' cannot load"))).toBe(
      false
    );
  });

  test('Claude user-only node settingSources rejects a project-only skill', async () => {
    await stageSkill(tmpDir, '.claude', 'project-only');
    const workflow = makeWorkflow(
      'test',
      [
        {
          id: 'step1',
          kind: 'agent',
          source: { kind: 'inline', prompt: 'do work' },
          skills: ['project-only'],
          settingSources: ['user'],
        } as unknown as DagNode,
      ],
      'claude'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

    expect(missingSkillIssues(issues)).toHaveLength(1);
  });

  describe('a plugin provider that declares skillDiscovery', () => {
    const pi = providerRegistry.get('pi');
    if (!pi) throw new Error('Pi is not registered');
    const stub = {
      ...pi,
      id: 'stub-plugin',
      displayName: 'Stub',
      builtIn: false,
      capabilities: { ...pi.capabilities, skills: true, settingSources: true },
      skillDiscovery: {
        project: ['.stub/skills'],
        user: ['skills'],
        userDirectory: { env: 'STUB_HOME', home: '.stub' },
      },
    };
    const registry: ProviderRegistry = {
      get: id => (id === stub.id ? stub : providerRegistry.get(id)),
      list: () => [...providerRegistry.list(), stub],
    };

    async function stageAt(dir: string, name: string): Promise<void> {
      await mkdir(join(dir, name), { recursive: true });
      await writeFile(join(dir, name, 'SKILL.md'), `# ${name}\n`);
    }

    function stubWorkflow(skillName: string): ResolvedWorkflow {
      return makeWorkflow(
        'test',
        [
          {
            id: 'step1',
            kind: 'agent',
            source: { kind: 'inline', prompt: 'do work' },
            skills: [skillName],
          } as unknown as DagNode,
        ],
        'stub-plugin'
      );
    }

    test('rejects a skill installed only under a shared root it does not declare', async () => {
      await stageSkill(tmpDir, '.agents', 'shared-skill');
      const issues = await validateWorkflowResources(
        stubWorkflow('shared-skill'),
        tmpDir,
        registry
      );
      const missing = missingSkillIssues(issues);
      expect(missing).toHaveLength(1);
      expect(missing[0].level).toBe('error');
      expect(missing[0].message).toContain("Stub skill 'shared-skill'");
    });

    test('project skills draw no host-user warning; user skills do, even when HOME is under cwd', async () => {
      process.env.HOME = join(tmpDir, 'home');
      await stageSkill(tmpDir, '.agents', 'shared-skill');
      await stageSkill(tmpDir, '.claude', 'claude-skill');
      await stageAt(join(tmpDir, '.stub', 'skills'), 'stub-skill');
      await stageSkill(process.env.HOME, '.agents', 'user-skill');
      const skillIssues = async (provider: string, skill: string) =>
        (
          await validateWorkflowResources(
            makeWorkflow(
              'test',
              [
                {
                  id: 'step1',
                  kind: 'agent',
                  source: { kind: 'inline', prompt: 'do work' },
                  skills: [skill],
                } as unknown as DagNode,
              ],
              provider
            ),
            tmpDir,
            registry
          )
        ).filter(issue => issue.field === 'skills');

      expect(await skillIssues('pi', 'shared-skill')).toEqual([]);
      expect(await skillIssues('claude', 'claude-skill')).toEqual([]);
      expect(await skillIssues('stub-plugin', 'stub-skill')).toEqual([]);
      expect(await skillIssues('pi', 'user-skill')).toEqual([
        expect.objectContaining({
          level: 'warning',
          message: "Skill 'user-skill' is available only in a host user directory",
        }),
      ]);
    });

    test('its install-level settingSources gate the user root', async () => {
      await stageAt(join(fakeHome, '.stub', 'skills'), 'user-skill');
      const workflow = stubWorkflow('user-skill');
      expect(
        missingSkillIssues(await validateWorkflowResources(workflow, tmpDir, registry))
      ).toHaveLength(0);

      const issues = await validateWorkflowResources(workflow, tmpDir, registry, {
        assistants: { 'stub-plugin': { settingSources: ['project'] } },
      });
      const missing = missingSkillIssues(issues);
      expect(missing).toHaveLength(1);
      expect(missing[0].level).toBe('error');
    });
  });
});

// =============================================================================
// validateWorkflowResources — declared contract compiles (#2453)
// =============================================================================

describe('validateWorkflowResources — output_format compiles', () => {
  test('no issue for the inert output_format on a loop_group itself', async () => {
    // The loader and this pass must agree: a group's own schema governs nothing, so a
    // dangling $ref there is not a contract failure here either.
    const workflow = makeWorkflow('test', [
      {
        id: 'group',
        kind: 'loop_group',
        output_format: { type: 'object', properties: { done: { $ref: '#/$defs/missing' } } },
        loop_group: {
          until_bash: 'exit 0',
          max_iterations: 1,
          nodes: [{ id: 'work', kind: 'exec', runtime: 'sh', script: 'echo done' }],
        },
      } as unknown as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

    expect(issues.filter(i => i.field === 'output_format')).toHaveLength(0);
  });

  test('error when a declared output_format cannot be compiled', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'plan',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'emit the plan result' },
        output_format: { type: 'object', properties: { ready: { $ref: '#/$defs/missing' } } },
      } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const errors = issues.filter(i => i.field === 'output_format');
    expect(errors).toHaveLength(1);
    expect(errors[0].level).toBe('error');
    expect(errors[0].nodeId).toBe('plan');
    expect(errors[0].message).toContain('cannot be compiled');
  });
});

describe('validateWorkflowResources — strict-schema compatibility', () => {
  const looseSchema = {
    type: 'object',
    properties: { ready: { type: 'boolean' }, note: { type: 'string' } },
    required: ['ready'],
  };

  function makeAgent(id: string, extra: Partial<DagNode> = {}): DagNode {
    return {
      id,
      kind: 'agent',
      source: { kind: 'inline', prompt: `do ${id}` },
      ...extra,
    } as DagNode;
  }

  test.each(['oneOf', 'anyOf'] as const)(
    'accepts inherited required fields in %s and reports unsupported conversions',
    async operator => {
      const schema = {
        type: 'object',
        properties: { status: { type: 'string' }, message: { type: 'string' } },
        required: ['status', 'message'],
        [operator]: [{ properties: { status: { enum: ['success', 'blocked'] } } }],
      };
      for (const [branch, expected] of [
        [schema, undefined],
        [
          { ...schema, [operator]: [{ properties: { status: {} }, additionalProperties: false }] },
          'additionalProperties',
        ],
        [{ ...schema, not: { properties: { status: { const: 'bad' } } } }, 'output_format.not'],
      ] as const) {
        const workflow = makeWorkflow('test', [makeAgent('plan', { output_format: branch })]);
        const issues = await validateWorkflowResources(
          workflow,
          tmpDir,
          providerRegistry,
          {},
          'codex'
        );
        const errors = issues.filter(i => i.field === 'output_format' && i.level === 'error');
        if (expected === undefined) expect(errors).toEqual([]);
        else {
          expect(errors).toHaveLength(1);
          expect(errors[0].message).toContain(expected);
          expect(errors[0].nodeId).toBe('plan');
        }
      }
    }
  );

  test('Codex-routed nested bare object reports the node and schema path', async () => {
    const workflow = makeWorkflow('test', [
      makeAgent('scope', {
        output_format: {
          type: 'object',
          properties: { pr: { type: 'object' } },
          required: ['pr'],
        },
      }),
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {}, 'codex');
    const errors = issues.filter(i => i.field === 'output_format' && i.level === 'error');

    expect(errors).toHaveLength(1);
    expect(errors[0].nodeId).toBe('scope');
    expect(errors[0].message).toContain('output_format.properties.pr');
    expect(errors[0].message).toContain("Provider 'codex'");
    expect(errors[0].hint).toContain('["object","null"]');
  });

  test('loop_group provider becomes the body provider during validation', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'group',
        kind: 'loop_group',
        provider: 'codex',
        loop_group: {
          until_bash: 'exit 0',
          max_iterations: 1,
          nodes: [makeAgent('body', { output_format: looseSchema })],
        },
      } as unknown as DagNode,
    ]);

    const issues = await validateWorkflowResources(
      workflow,
      tmpDir,
      providerRegistry,
      {},
      'claude'
    );
    const errors = issues.filter(i => i.field === 'output_format' && i.level === 'error');

    expect(errors).toHaveLength(1);
    expect(errors[0].nodeId).toBe('body');
    expect(errors[0].message).toContain("Provider 'codex'");
  });

  test('workflow: node with loose schema under Codex does not double-report', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'sub',
        kind: 'workflow',
        workflow: 'child',
        output_format: looseSchema,
      } as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {}, 'codex');
    const outputFormatIssues = issues.filter(
      i => i.field === 'output_format' && i.level === 'error'
    );
    // Ownership error fires; strict-schema error must NOT also fire.
    expect(outputFormatIssues).toHaveLength(1);
    expect(outputFormatIssues[0].message).toContain('returns:');
  });

  test('bash node with bare object output_format under Codex is not flagged', async () => {
    const workflow = makeWorkflow('test', [
      {
        id: 'run',
        kind: 'exec',
        runtime: 'sh',
        script: 'echo {}',
        output_format: { type: 'object' },
      } as unknown as DagNode,
    ]);

    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {}, 'codex');
    const errs = issues.filter(i => i.field === 'output_format' && i.level === 'error');
    expect(errs).toHaveLength(0);
  });
});

describe('validateWorkflowResources — loose output schemas', () => {
  const looseSchema = {
    type: 'object',
    properties: { verdict: { type: 'string', enum: ['review', 'skip'] } },
  };

  test.each(['claude', 'pi'] as const)(
    'warns once with provider %s and remains valid',
    async provider => {
      const workflow = makeWorkflow('loose', [
        dagNodeSchema.parse({ id: 'classify', prompt: 'decide', output_format: looseSchema }),
      ]);
      const issues = await validateWorkflowResources(
        workflow,
        tmpDir,
        providerRegistry,
        {},
        provider
      );
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        level: 'warning',
        nodeId: 'classify',
        field: 'output_format',
      });
      expect(issues[0].message).toContain("Node 'classify'");
      expect(issues[0].message).toContain('required');
      expect(issues[0].message).toContain('additionalProperties: false');
      expect(makeWorkflowResult(workflow.name, issues).valid).toBe(true);
    }
  );

  test.each([
    ['object-or-null', { ...looseSchema, type: ['object', 'null'] }, 1],
    ['properties without type', { properties: looseSchema.properties }, 1],
    ['empty required', { ...looseSchema, required: [] }, 1],
    ['explicitly open', { ...looseSchema, additionalProperties: true }, 1],
    ['open record', { ...looseSchema, additionalProperties: { type: 'string' } }, 1],
    ['tight', { ...looseSchema, required: ['verdict'], additionalProperties: false }, 0],
    ['required only', { ...looseSchema, required: ['verdict'] }, 0],
    ['additionalProperties only', { ...looseSchema, additionalProperties: false }, 0],
    ['non-object', { type: 'string' }, 0],
    ['bare object', { type: 'object' }, 0],
  ])('%s schema warning count', async (_name, schema, count) => {
    const workflow = makeWorkflow('test', [
      dagNodeSchema.parse({ id: 'classify', prompt: 'decide', output_format: schema }),
    ]);
    const issues = await validateWorkflowResources(
      workflow,
      tmpDir,
      providerRegistry,
      {},
      'claude'
    );
    expect(issues.filter(i => i.field === 'output_format')).toHaveLength(count);
  });

  test('Codex strict-schema error suppresses the warning', async () => {
    const workflow = makeWorkflow('test', [
      dagNodeSchema.parse({ id: 'classify', prompt: 'decide', output_format: looseSchema }),
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {}, 'codex');
    expect(issues.filter(i => i.field === 'output_format')).toEqual([
      expect.objectContaining({ level: 'error', nodeId: 'classify' }),
    ]);
  });

  test('checks enforced exec and loop schemas and body nodes, skipping inert kinds and wait', async () => {
    const nodes = [
      { id: 'bash', bash: 'echo {}' },
      { id: 'script', script: 'console.log("{}")', runtime: 'bun' },
      { id: 'loop', loop: { prompt: 'decide', until_bash: 'exit 0', max_iterations: 1 } },
      { id: 'halt', cancel: 'stop' },
      {
        id: 'group',
        loop_group: {
          until_bash: 'exit 0',
          max_iterations: 1,
          nodes: [{ id: 'body', prompt: 'decide', output_format: looseSchema }],
        },
      },
    ].map(node => dagNodeSchema.parse({ ...node, output_format: looseSchema }));
    nodes.push(dagNodeSchema.parse({ id: 'wait', wait: { duration_ms: 1 } }));
    const issues = await validateWorkflowResources(
      makeWorkflow('test', nodes),
      tmpDir,
      providerRegistry,
      {},
      'claude'
    );
    expect(issues.filter(i => i.field === 'output_format').map(i => i.nodeId)).toEqual([
      'bash',
      'script',
      'loop',
      'body',
    ]);
  });
});

describe('validateWorkflowResources — provider resolution', () => {
  function prompt(id: string, extra: Record<string, unknown> = {}) {
    return dagNodeSchema.parse({ id, prompt: 'Write the change.', ...extra });
  }

  function providerIssues(issues: Awaited<ReturnType<typeof validateWorkflowResources>>) {
    return issues.filter(issue => issue.level === 'error' && issue.field === 'provider');
  }

  function resolutionScope(workflow: ResolvedWorkflow) {
    const assistant = undefined;
    const models = assistantModelDefaults({ assistants: {} });
    const aiProfile = buildAiProfile(assistant, { repoTiers: undefined, repoAliases: undefined });
    return {
      models,
      aiProfile,
      scope: resolveWorkflowModelScope(workflow, assistant, models, aiProfile),
    };
  }

  test('an unqualified prompt with no default fails the same way resolveNodeModel does', async () => {
    const workflow = makeWorkflow('test', [prompt('draft')]);
    const draft = workflow.nodes[0];
    if (draft === undefined) throw new Error('expected draft');
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);
    const { models, aiProfile, scope } = resolutionScope(workflow);

    expect(providerIssues(issues)).toEqual([
      expect.objectContaining({
        level: 'error',
        field: 'provider',
        nodeId: 'draft',
        message: expect.stringContaining('No default provider'),
        hint: expect.stringContaining('archon ai default <provider>'),
      }),
    ]);
    expect(issues.filter(issue => issue.level === 'error')).toHaveLength(1);
    expect(providerIssues(issues)[0]?.hint).toContain('provider:');
    expect(providerIssues(issues)[0]?.hint).toContain('@alias');
    expect(() => resolveNodeModel(draft, scope, models, aiProfile)).toThrow(NoDefaultProviderError);

    const none = { get: () => undefined, list: () => [] };
    const [withoutProviders] = providerIssues(
      await validateWorkflowResources(workflow, tmpDir, none)
    );
    expect(withoutProviders?.message).toBe(NO_PROVIDER_INSTALLED_MESSAGE);
  });

  test('an install model that does not resolve is refused with the message chat gives', async () => {
    const workflow = makeWorkflow('test', [prompt('draft', { provider: 'claude' })]);
    const issues = await validateWorkflowResources(
      workflow,
      tmpDir,
      providerRegistry,
      { assistants: { claude: { model: '@missing' } } },
      'claude'
    );
    let refusal = '';
    try {
      resolveInstallModel(buildAiProfile('claude'), 'claude', '@missing');
    } catch (error) {
      refusal = (error as Error).message;
    }
    expect(refusal).toContain('@missing');
    expect(issues.filter(issue => issue.level === 'error').map(issue => issue.message)).toEqual([
      refusal,
    ]);
  });

  // A run and a dry run refuse it; validate only warns, so a workflow can be saved before
  // its provider is installed.
  test.each([
    ['named on the node', { provider: 'retired' }, undefined],
    ['named on the workflow', {}, 'retired'],
    ['reached through a tier', { model: 'large' }, undefined],
  ])(
    'a provider that is not installed is a warning naming the fix when %s',
    async (_, fields, workflowProvider) => {
      const workflow = makeWorkflow('test', [prompt('draft', fields)], workflowProvider);
      const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
        tiers: { large: { provider: 'retired', model: 'm' } },
      });

      expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
      expect(issues.filter(issue => issue.field === 'provider')).toEqual([
        expect.objectContaining({
          level: 'warning',
          nodeId: 'draft',
          message: expect.stringContaining("Unknown provider: 'retired'"),
          hint: expect.stringContaining('Install the provider'),
        }),
      ]);
    }
  );

  test('loop_group children use the group provider or report their own missing provider', async () => {
    for (const provider of ['claude', undefined]) {
      const workflow = makeWorkflow('test', [
        dagNodeSchema.parse({
          id: 'group',
          provider,
          loop_group: {
            until_bash: 'exit 0',
            max_iterations: 1,
            nodes: [{ id: 'draft', prompt: 'Write the change.' }],
          },
        }),
      ]);
      const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

      expect(providerIssues(issues)).toEqual(
        provider === 'claude'
          ? []
          : [
              expect.objectContaining({
                nodeId: 'draft',
                message: expect.stringContaining('No default provider'),
              }),
            ]
      );
    }
  });

  test('a resolvable tier or alias needs no default', async () => {
    const workflow = makeWorkflow('test', [
      prompt('tiered', { model: 'medium' }),
      prompt('aliased', { model: '@reviewer' }),
    ]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      tiers: { medium: { provider: 'claude', model: 'sonnet' } },
      aliases: { '@reviewer': { provider: 'claude', model: 'sonnet' } },
    });

    expect(providerIssues(issues)).toEqual([]);
    expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
  });

  test('a literal model string does not name a provider', async () => {
    const workflow = makeWorkflow('test', [prompt('draft', { model: 'gpt-5.5' })]);
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

    expect(providerIssues(issues).map(issue => issue.nodeId)).toEqual(['draft']);
  });

  test('a configured default provider keeps an unqualified prompt valid', async () => {
    const workflow = makeWorkflow('test', [prompt('draft')]);
    const byArgument = await validateWorkflowResources(
      workflow,
      tmpDir,
      providerRegistry,
      undefined,
      'claude'
    );
    const byConfig = await validateWorkflowResources(workflow, tmpDir, providerRegistry, {
      assistant: 'claude',
    });

    expect(providerIssues(byArgument)).toEqual([]);
    expect(providerIssues(byConfig)).toEqual([]);
  });

  test('a workflow-level tier without a default does not escape validation', async () => {
    const workflow = makeWorkflow(
      'test',
      [
        prompt('draft'),
        prompt('named', { provider: 'claude' }),
        dagNodeSchema.parse({ id: 'shell', bash: 'true' }),
      ],
      undefined,
      {
        model: 'medium',
      }
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, providerRegistry);

    expect(issues.filter(issue => issue.field === 'model')).toHaveLength(1);
    expect(providerIssues(issues).map(issue => issue.nodeId)).toEqual(['draft']);
  });
});

describe('validateWorkflowResources — fields the provider ignores', () => {
  // No shipped provider lacks reasoning control, env injection or named skills, so
  // `lean` is Pi without them.
  const pi = providerRegistry.get('pi');
  if (pi === undefined) throw new Error('expected the pi provider');
  const lean = {
    ...pi,
    id: 'lean',
    displayName: 'Lean',
    capabilities: { ...pi.capabilities, effortControl: false, envInjection: false, skills: false },
  };
  const registry: ProviderRegistry = {
    get: id => (id === 'lean' ? lean : providerRegistry.get(id)),
    list: () => [...providerRegistry.list(), lean],
  };
  // The warning a run sends when it dispatches the node, word for word.
  const runWarning = (nodeId: string, field: string, provider: string): string =>
    `Node '${nodeId}' uses ${field} but ${provider} doesn't support it — this will be ignored.`;

  const cases: {
    field: string;
    provider: string;
    node: Record<string, unknown>;
    workflow?: Partial<WorkflowDefinition>;
    config?: Parameters<typeof validateWorkflowResources>[3];
    /** The node the finding is on; none for a field set at workflow level. */
    nodeId?: string | null;
    /** Where the hint sends the operator: the node unless the field came from elsewhere. */
    hint?: string;
  }[] = [
    // One case per place a field can come from: the node, the workflow, a tier and config.
    { field: 'settingSources', provider: 'codex', node: { settingSources: ['project'] } },
    {
      field: 'effort',
      provider: 'lean',
      node: {},
      workflow: { effort: 'high' },
      nodeId: null,
      hint: 'workflow level',
    },
    {
      field: 'effort',
      provider: 'lean',
      node: { model: 'medium' },
      config: { tiers: { medium: { provider: 'lean', model: 'a/b', effort: 'high' } } },
      hint: 'tier or alias',
    },
    {
      field: 'env',
      provider: 'lean',
      node: {},
      config: { env: { TOKEN: 'x' } },
      hint: 'config',
    },
    {
      field: 'fallbackModel',
      provider: 'codex',
      node: {},
      workflow: { fallbackModel: 'gpt-5' },
      nodeId: null,
      hint: 'workflow level',
    },
    {
      field: 'sandbox',
      provider: 'codex',
      node: {},
      workflow: { sandbox: { enabled: true } },
      nodeId: null,
      hint: 'workflow level',
    },
  ];

  for (const {
    field,
    provider,
    node,
    workflow,
    config,
    nodeId = 'step',
    hint = 'from the node',
  } of cases) {
    test(`${field} on ${provider} (${JSON.stringify({ ...node, ...workflow, ...config })})`, async () => {
      const parsed = dagNodeSchema.parse({
        id: 'step',
        ...('approval' in node ? {} : { prompt: 'Write the change.' }),
        ...node,
      });
      const issues = await validateWorkflowResources(
        makeWorkflow('test', [parsed], provider, workflow),
        tmpDir,
        registry,
        config
      );

      expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
      const found = issues.filter(issue => issue.field === field);
      expect(found).toEqual([
        expect.objectContaining({ level: 'warning', hint: expect.stringContaining(hint) }),
      ]);
      // A node's finding carries the run's warning; the workflow's is on no node.
      if (nodeId === null) expect(found[0]?.nodeId).toBeUndefined();
      else expect(found[0]).toMatchObject({ nodeId, message: runWarning(nodeId, field, provider) });
    });
  }

  test('a field the provider honours is not reported', async () => {
    const workflow = makeWorkflow(
      'test',
      [dagNodeSchema.parse({ id: 'step', prompt: 'Write.', maxBudgetUsd: 1, effort: 'high' })],
      'claude'
    );
    const issues = await validateWorkflowResources(workflow, tmpDir, registry);

    expect(issues).toEqual([]);
  });
});

describe('validateWorkflowResources — what the run decides about the resolved provider', () => {
  // No shipped provider lacks session resume or fork, so `stateless` is Pi without
  // resume and `resume-only` is Pi that resumes in place.
  const pi = providerRegistry.get('pi');
  if (pi === undefined) throw new Error('expected the pi provider');
  const variant = (id: string, caps: Partial<typeof pi.capabilities>) => ({
    ...pi,
    id,
    displayName: id,
    capabilities: { ...pi.capabilities, ...caps },
  });
  const variants = [
    variant('stateless', { sessionResume: false, sessionFork: false }),
    variant('resume-only', { sessionResume: true, sessionFork: false }),
  ];
  const registry: ProviderRegistry = {
    get: id => variants.find(v => v.id === id) ?? providerRegistry.get(id),
    list: () => [...providerRegistry.list(), ...variants],
  };
  const aliases = {
    '@stateless': { provider: 'stateless', model: 'm' },
    '@resume-only': { provider: 'resume-only', model: 'm' },
    '@claude': { provider: 'claude', model: 'sonnet' },
  };
  const validate = (nodes: Record<string, unknown>[], extra: Partial<WorkflowDefinition> = {}) =>
    validateWorkflowResources(
      makeWorkflow(
        'test',
        nodes.map(node => dagNodeSchema.parse(node)),
        'claude',
        extra
      ),
      tmpDir,
      registry,
      { aliases }
    );

  const summary = (issues: Awaited<ReturnType<typeof validate>>) =>
    issues.map(({ level, nodeId, field }) => ({ level, nodeId, field }));

  test('a spend ceiling refuses a node whose provider cannot report cost, as run start does', async () => {
    const nodes = [
      { id: 'priced', prompt: 'p' },
      { id: 'unpriced', prompt: 'p', provider: 'codex', when: "'a' == 'b'" },
    ];
    const issues = await validate(nodes, { budget: { max_spend_usd: 5 } });
    expect(summary(issues)).toEqual([{ level: 'error', nodeId: 'unpriced', field: 'budget' }]);
    expect(issues[0]?.message).toContain(
      "node 'unpriced' runs on provider 'codex', which does not report cost"
    );
    expect(await validate(nodes, { budget: { max_work_units: 3 } })).toEqual([]);
  });

  /** Write the workflow files and return one as discovery loads it. */
  async function discover(files: Record<string, string[]>, name: string) {
    const dir = join(tmpDir, '.archon', 'workflows');
    await mkdir(dir, { recursive: true });
    for (const [file, lines] of Object.entries(files)) {
      await writeFile(join(dir, file), lines.join('\n'));
    }
    const catalog = await discoverWorkflows(tmpDir, { loadDefaults: false });
    const found = catalog.workflows.find(entry => entry.workflow.name === name);
    if (!found) throw new Error(`${name} not discovered: ${JSON.stringify(catalog.errors)}`);
    return found.workflow;
  }

  const fanOutParent = [
    'name: parent',
    'description: d',
    'nodes:',
    '  - id: list',
    `    bash: echo '["a"]'`,
    '  - id: fan',
    '    include: block',
    '    depends_on: [list]',
    '    fan_out: { items: $list.output, as: item }',
  ];
  const block = (...work: string[]) => [
    'name: block',
    'description: d',
    'nodes:',
    '  - id: work',
    '    prompt: work',
    ...work.map(line => `    ${line}`),
  ];

  /** Validate a discovered workflow and run its run-start preflight on the same provider. */
  async function validateAndStart(
    workflow: Awaited<ReturnType<typeof discover>>,
    provider: string
  ) {
    const issues = await validateWorkflowResources(
      workflow,
      tmpDir,
      registry,
      { aliases },
      provider
    );
    const runStart = () =>
      assertRunCapabilities(
        registry,
        workflow,
        providerRunStart(provider, buildAiProfile(provider, { repoAliases: aliases })),
        { kind: 'host' }
      );
    return { issues, runStart };
  }

  test('a provider its model ref overrides is a provider warning on the node that declares it', async () => {
    const issues = await validate([
      { id: 'step', prompt: 'Write.', provider: 'pi', model: '@claude' },
    ]);

    expect(summary(issues)).toEqual([{ level: 'warning', nodeId: 'step', field: 'provider' }]);
  });

  test('a workflow-level provider its model ref overrides is one warning at workflow level', async () => {
    const workflow = await discover(
      {
        'wf.yaml': [
          'name: wf',
          'description: d',
          'provider: pi',
          "model: '@claude'",
          'nodes:',
          '  - id: one',
          '    prompt: one',
          '  - id: two',
          '    prompt: two',
        ],
      },
      'wf'
    );

    const issues = await validateWorkflowResources(workflow, tmpDir, registry, { aliases });

    expect(summary(issues)).toEqual([{ level: 'warning', nodeId: undefined, field: 'provider' }]);
    expect(issues[0]?.message).toContain("Workflow 'wf'");
  });

  /** Each provider-invoking node's id, with the provider the run's walk resolves it to. */
  function resolvedProviders(workflow: Awaited<ReturnType<typeof discover>>, provider: string) {
    const resolved: Record<string, string | undefined> = {};
    walkProviderInvokingNodes(
      workflow.nodes,
      {
        ...providerRunStart(provider, buildAiProfile(provider, { repoAliases: aliases })),
        persistSessions: false,
      },
      ({ node, resolved: r }) => {
        resolved[node.id] = r.ok ? r.resolution.provider : undefined;
      }
    );
    return resolved;
  }

  // The workflow's `model:` moves it to Claude. `b` repeats `provider: codex`, so it inherits
  // the model too and runs on Claude, where its skill loads and it can fork `a`'s Claude
  // session. A source that pins its own literal Codex model stays on Codex, and
  // the run refuses the resume.
  const parity = [
    { name: 'accepted', source: [], providers: { a: 'claude', b: 'claude' }, refused: false },
    {
      name: 'refused',
      source: ['    provider: codex', '    model: gpt-5'],
      providers: { a: 'codex', b: 'claude' },
      refused: true,
    },
  ];
  for (const { name, source, providers, refused } of parity) {
    test(`validate judges the graph its run executes (${name})`, async () => {
      const skill = join(tmpDir, '.claude', 'skills', 'review-kit');
      await mkdir(skill, { recursive: true });
      await writeFile(join(skill, 'SKILL.md'), '---\nname: review-kit\ndescription: d\n---\n');
      const lines = [
        'name: equal',
        'description: d',
        'provider: codex',
        "model: '@claude'",
        'nodes:',
        '  - id: a',
        '    prompt: a',
        ...source,
        '  - id: b',
        '    prompt: b',
        '    provider: codex',
        '    skills: [review-kit]',
        '    depends_on: [a]',
        '    context: { resume: a }',
      ];
      const discovered = await discover({ 'equal.yaml': lines }, 'equal');

      const { issues, runStart } = await validateAndStart(discovered, 'claude');

      expect(resolvedProviders(discovered, 'claude')).toEqual(providers);
      expect(summary(issues)).toEqual([
        { level: 'warning', nodeId: undefined, field: 'provider' },
        ...(refused ? [{ level: 'error' as const, nodeId: 'b', field: 'context' }] : []),
      ]);
      if (refused) expect(runStart).toThrow();
      else expect(runStart).not.toThrow();
    });
  }

  test('an ignored field an included workflow set names that workflow, not the caller', async () => {
    const caller = await discover(
      {
        'block.yaml': [
          'name: block',
          'description: d',
          'provider: codex',
          'fallbackModel: gpt-5',
          'nodes:',
          '  - id: a',
          '    prompt: a',
        ],
        'caller.yaml': [
          'name: caller',
          'description: d',
          'nodes:',
          '  - id: part',
          '    include: block',
        ],
      },
      'caller'
    );

    const issues = await validateWorkflowResources(caller, tmpDir, registry, { aliases }, 'claude');

    const ignored = issues.filter(issue => issue.field === 'fallbackModel');
    expect(ignored).toEqual([
      expect.objectContaining({ level: 'warning', message: expect.stringContaining("'block'") }),
    ]);
    expect(ignored[0]?.nodeId).toBeUndefined();
  });

  test("the caller's webSearchMode on an included node stays the caller's finding", async () => {
    const caller = await discover(
      {
        'block.yaml': ['name: block', 'description: d', 'nodes:', '  - id: a', '    prompt: a'],
        'caller.yaml': [
          'name: caller',
          'description: d',
          'webSearchMode: live',
          'nodes:',
          '  - id: part',
          '    include: block',
        ],
      },
      'caller'
    );

    const issues = await validateWorkflowResources(caller, tmpDir, registry, { aliases }, 'claude');

    const ignored = issues.filter(issue => issue.field === 'webSearchMode');
    expect(ignored).toHaveLength(1);
    expect(ignored[0]?.nodeId).toBeUndefined();
    expect(ignored[0]?.message).not.toContain("'block'");
  });

  test('a caller reports a broken model ref its included workflow declares', async () => {
    const caller = await discover(
      {
        'block.yaml': [
          'name: block',
          'description: d',
          "model: '@missing'",
          'nodes:',
          '  - id: a',
          '    prompt: a',
        ],
        'caller.yaml': [
          'name: caller',
          'description: d',
          'nodes:',
          '  - id: part',
          '    include: block',
        ],
      },
      'caller'
    );

    const issues = await validateWorkflowResources(caller, tmpDir, registry, { aliases }, 'claude');

    // On the included workflow that wrote it: an expanded node has nothing to edit.
    expect(summary(issues)).toEqual([{ level: 'error', nodeId: undefined, field: 'model' }]);
    expect(issues[0]?.message).toContain("Workflow 'block'");
  });

  test("an included workflow's provider its own model overrides is warned on each of its nodes", async () => {
    const caller = await discover(
      {
        'block.yaml': [
          'name: block',
          'description: d',
          'provider: pi',
          "model: '@claude'",
          'nodes:',
          '  - id: a',
          '    prompt: a',
          '  - id: b',
          '    prompt: b',
        ],
        'caller.yaml': [
          'name: caller',
          'description: d',
          'nodes:',
          '  - id: part',
          '    include: block',
        ],
      },
      'caller'
    );

    const issues = await validateWorkflowResources(caller, tmpDir, registry, { aliases }, 'claude');

    // As before the collapse: the caller's workflow-level report covers only its own.
    expect(summary(issues)).toEqual([
      { level: 'warning', nodeId: 'part__a', field: 'provider' },
      { level: 'warning', nodeId: 'part__b', field: 'provider' },
    ]);
  });

  test('a resolved provider without session resume is an error for persist_session and context: same', async () => {
    expect(
      summary(
        await validate([
          { id: 'step', prompt: 'Write.', model: '@stateless', persist_session: true },
        ])
      )
    ).toEqual([{ level: 'error', nodeId: 'step', field: 'persist_session' }]);
    expect(
      summary(
        await validate([{ id: 'step', prompt: 'Write.', model: '@stateless', context: 'same' }])
      )
    ).toEqual([{ level: 'error', nodeId: 'step', field: 'context' }]);
  });

  test('a resolved provider that cannot fork is a warning for persist_session and context: same', async () => {
    expect(
      summary(
        await validate([
          { id: 'step', prompt: 'Write.', model: '@resume-only', persist_session: true },
        ])
      )
    ).toEqual([{ level: 'warning', nodeId: 'step', field: 'persist_session' }]);
    expect(
      summary(
        await validate([{ id: 'step', prompt: 'Write.', model: '@resume-only', context: 'same' }])
      )
    ).toEqual([{ level: 'warning', nodeId: 'step', field: 'context' }]);
  });

  test('the workflow persist_sessions default reaches top-level nodes, not loop_group bodies', async () => {
    const body = { id: 'body', prompt: 'Write.', model: '@stateless' };
    const issues = await validate(
      [
        { id: 'top', prompt: 'Write.', model: '@stateless' },
        { id: 'group', loop_group: { until_bash: 'true', max_iterations: 2, nodes: [body] } },
      ],
      { persist_sessions: true }
    );

    expect(summary(issues)).toEqual([{ level: 'error', nodeId: 'top', field: 'persist_session' }]);
  });

  test('a declared provider its model ref overrides is not judged', async () => {
    const issues = await validate([
      {
        id: 'step',
        prompt: 'Write.',
        provider: 'stateless',
        model: '@claude',
        persist_session: true,
      },
    ]);

    expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
  });

  test('a composed fan-out body is judged on the provider the parent gives it', async () => {
    const parent = await discover(
      { 'block.yaml': block('persist_session: true'), 'parent.yaml': fanOutParent },
      'parent'
    );

    const { issues, runStart } = await validateAndStart(parent, 'stateless');

    expect(summary(issues).filter(issue => issue.level === 'error')).toEqual([
      { level: 'error', nodeId: expect.stringContaining('work'), field: 'persist_session' },
    ]);
    expect(runStart).toThrow();
  });

  test('a composed fan-out body is checked for the strict schema its inherited provider requires', async () => {
    const parent = await discover(
      {
        'block.yaml': block('output_format: { type: object }'),
        'parent.yaml': fanOutParent,
      },
      'parent'
    );

    const { issues, runStart } = await validateAndStart(parent, 'codex');

    expect(summary(issues).filter(issue => issue.level === 'error')).toEqual([
      { level: 'error', nodeId: expect.stringContaining('work'), field: 'output_format' },
    ]);
    expect(runStart).toThrow();
  });

  test.each([
    ['codex', 'claude'],
    ['claude', 'codex'],
  ])(
    'a fan-out block reused under %s and %s is checked once per occurrence',
    async (first, second) => {
      const group = (id: string, provider: string) => [
        `  - id: ${id}`,
        `    provider: ${provider}`,
        '    loop_group:',
        '      until_bash: "true"',
        '      max_iterations: 1',
        '      nodes:',
        '        - id: inc',
        '          include: fanner',
      ];
      const parent = await discover(
        {
          'block.yaml': block('output_format: { type: object }'),
          'fanner.yaml': ['name: fanner', ...fanOutParent.slice(1)],
          'reuse.yaml': [
            'name: reuse',
            'description: d',
            'nodes:',
            ...group('g1', first),
            ...group('g2', second),
            '    depends_on: [g1]',
          ],
        },
        'reuse'
      );

      const { issues, runStart } = await validateAndStart(parent, 'claude');

      expect(summary(issues).filter(issue => issue.level === 'error')).toEqual([
        { level: 'error', nodeId: expect.stringContaining('work'), field: 'output_format' },
      ]);
      expect(runStart).toThrow();
    }
  );

  test('a composed fan-out body with an undefined alias is an error on the parent', async () => {
    const parent = await discover(
      { 'block.yaml': block("model: '@missing'"), 'parent.yaml': fanOutParent },
      'parent'
    );

    const { issues, runStart } = await validateAndStart(parent, 'claude');

    expect(summary(issues).filter(issue => issue.level === 'error')).toEqual([
      { level: 'error', nodeId: expect.stringContaining('work'), field: 'model' },
    ]);
    expect(runStart).toThrow();
  });

  describe('a named resume across resolved providers', () => {
    /** Validate and start a discovered workflow under an install whose tiers decide providers. */
    async function validateAndStartWithTiers(
      lines: string[],
      tiers: Record<string, { provider: string; model: string }>
    ) {
      const workflow = await discover(
        { 'wf.yaml': ['name: wf', 'description: d', ...lines] },
        'wf'
      );
      const issues = await validateWorkflowResources(
        workflow,
        tmpDir,
        registry,
        { assistant: 'claude', tiers, aliases },
        'claude'
      );
      const runStart = () =>
        assertRunCapabilities(
          registry,
          workflow,
          providerRunStart(
            'claude',
            buildAiProfile('claude', { repoTiers: tiers, repoAliases: aliases })
          ),
          { kind: 'host' }
        );
      return { issues, runStart };
    }
    const caps = (id: string) => {
      const descriptor = registry.get(id);
      if (descriptor === undefined) throw new Error(`expected the ${id} provider`);
      return descriptor.capabilities;
    };
    const codexLarge = { large: { provider: 'codex', model: 'gpt-5.1' } };

    test('a source a tier moves to another provider is one error on the consumer, at validate and run start', async () => {
      const { issues, runStart } = await validateAndStartWithTiers(
        [
          'nodes:',
          '  - id: a',
          '    prompt: a',
          '    model: large',
          '  - id: b',
          '    prompt: b',
          '    depends_on: [a]',
          '    context: { resume: a }',
        ],
        codexLarge
      );
      const message = namedResumeProblem('b', "'a'", 'codex', 'claude', caps('claude'));

      expect(issues.filter(issue => issue.level === 'error')).toEqual([
        expect.objectContaining({ level: 'error', nodeId: 'b', field: 'context', message }),
      ]);
      expect(runStart).toThrow(message);
    });

    test('a declared mismatch the tier resolves to one provider is not refused', async () => {
      const { issues, runStart } = await validateAndStartWithTiers(
        [
          'nodes:',
          '  - id: a',
          '    prompt: a',
          '    provider: codex',
          '    model: large',
          '  - id: b',
          '    prompt: b',
          '    provider: claude',
          '    depends_on: [a]',
          '    context: { resume: a }',
        ],
        { large: { provider: 'claude', model: 'sonnet' } }
      );

      expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
      expect(runStart).not.toThrow();
    });

    test('a consumer whose resolved provider cannot fork is an error', async () => {
      const { issues, runStart } = await validateAndStartWithTiers(
        [
          "model: '@resume-only'",
          'nodes:',
          '  - id: a',
          '    prompt: a',
          '  - id: b',
          '    prompt: b',
          '    depends_on: [a]',
          '    context: { resume: a }',
        ],
        {}
      );
      const message = namedResumeProblem(
        'b',
        "'a'",
        'resume-only',
        'resume-only',
        caps('resume-only')
      );

      expect(summary(issues).filter(issue => issue.level === 'error')).toEqual([
        { level: 'error', nodeId: 'b', field: 'context' },
      ]);
      expect(issues.find(issue => issue.nodeId === 'b')?.message).toBe(message);
      expect(runStart).toThrow(message);
    });

    test('a body consumer of an enclosing source is judged on the provider its group gives it', async () => {
      const { issues, runStart } = await validateAndStartWithTiers(
        [
          'nodes:',
          '  - id: a',
          '    prompt: a',
          '  - id: g',
          '    depends_on: [a]',
          '    model: large',
          '    loop_group:',
          '      until_bash: "true"',
          '      max_iterations: 1',
          '      nodes:',
          '        - id: b',
          '          prompt: b',
          '          context: { resume: a }',
        ],
        codexLarge
      );
      const message = namedResumeProblem('b', "'a'", 'claude', 'codex', caps('codex'));

      expect(issues.filter(issue => issue.level === 'error')).toEqual([
        expect.objectContaining({ nodeId: 'b', field: 'context', message }),
      ]);
      expect(runStart).toThrow(message);
    });

    test('sibling loop_group bodies that reuse a source id pair within their own body', async () => {
      const group = (id: string, model: string) => [
        `  - id: ${id}`,
        '    loop_group:',
        '      until_bash: "true"',
        '      max_iterations: 1',
        '      nodes:',
        '        - id: s',
        '          prompt: s',
        `          model: ${model}`,
        '        - id: c',
        '          prompt: c',
        `          model: ${model}`,
        '          depends_on: [s]',
        '          context: { resume: s }',
      ];
      const { issues, runStart } = await validateAndStartWithTiers(
        ['nodes:', ...group('g1', 'large'), ...group('g2', "'@claude'"), '    depends_on: [g1]'],
        codexLarge
      );

      expect(issues.filter(issue => issue.level === 'error')).toEqual([]);
      expect(runStart).not.toThrow();
    });
  });
});
