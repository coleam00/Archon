// @archon-test-isolated
import { providerRegistry } from '@archon/providers';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'fs/promises';
import { removeTempTree } from '@archon/paths/test-utils';
import { discoverWorkflows, discoverWorkflowsWithConfig } from './workflow-discovery';
import { DEFAULT_WORKFLOW_SOURCE_CONFIG, liveSourceRoots } from './workflow-source';
import { COMPILED_LOOP_COMMAND, type LoopWithCompiledCommand } from './compiled-command';
import { isLoopGroupNode, isLoopNode } from './schemas';
import type { DagNode } from './schemas';

const tempDirectories: string[] = [];

test('discovery reports an inaccessible global workflow scope but tolerates a missing one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'archon-global-workflow-read-'));
  const globalWorkflows = join(root, 'workflows');
  const sourceRoots = { ...liveSourceRoots(null, DEFAULT_WORKFLOW_SOURCE_CONFIG), globalWorkflows };
  const realAccess = fs.access;
  let code = 'EACCES';
  const accessSpy = spyOn(fs, 'access').mockImplementation(async (path, mode) => {
    if (path === globalWorkflows) {
      throw Object.assign(new Error('global workflow scope unavailable'), { code });
    }
    return realAccess(path, mode);
  });
  try {
    const result = await discoverWorkflows(null, {
      loadDefaults: false,
      sourceRoots,
    });
    expect(result.errors).toContainEqual({
      filename: globalWorkflows,
      error: 'global workflow scope unavailable',
      errorType: 'read_error',
      cause: expect.objectContaining({ code: 'EACCES' }),
      source: 'global',
    });
    code = 'ENOENT';
    const missing = await discoverWorkflows(null, {
      loadDefaults: false,
      sourceRoots,
    });
    expect(missing.errors).toEqual([]);
  } finally {
    accessSpy.mockRestore();
    await removeTempTree(root);
  }
});

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))
  );
});

describe('discoverWorkflows — nested included command compilation', () => {
  test('pre-resolves command files for a compose-only target', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
    tempDirectories.push(cwd);
    const workflowDir = join(cwd, '.archon', 'workflows');
    const commandDir = join(cwd, '.archon', 'commands');
    await Promise.all([
      mkdir(workflowDir, { recursive: true }),
      mkdir(commandDir, { recursive: true }),
    ]);
    await writeFile(
      join(workflowDir, 'block.yaml'),
      JSON.stringify({
        name: 'command-block',
        description: 'Used only by runtime-width composition',
        inputs: { item: { required: true } },
        returns: 'review',
        nodes: [{ id: 'review', command: 'review-item' }],
      })
    );
    await writeFile(
      join(workflowDir, 'parent.yaml'),
      JSON.stringify({
        name: 'parent',
        description: 'Fans out a command-backed block',
        nodes: [
          { id: 'items', bash: 'echo ["a"]' },
          {
            id: 'reviews',
            include: 'command-block',
            depends_on: ['items'],
            fan_out: { items: '$items.output', as: 'item', max_parallel: 1 },
          },
        ],
      })
    );
    await writeFile(join(commandDir, 'review-item.md'), 'Review $INPUTS.item.');

    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });

    expect(result.errors.filter(error => error.filename === 'parent.yaml')).toHaveLength(0);
    expect(result.workflows.map(item => item.workflow.name)).toContain('parent');
  });

  test("compiles an included command from the project config's command folder", async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
    tempDirectories.push(cwd);
    const workflowDir = join(cwd, '.archon', 'workflows');
    await mkdir(workflowDir, { recursive: true });
    await mkdir(join(cwd, 'tools', 'cmds'), { recursive: true });
    await writeFile(join(cwd, 'tools', 'cmds', 'hello.md'), 'Hello from tools');
    const block = { name: 'block', description: 'd', nodes: [{ id: 'greet', command: 'hello' }] };
    const parent = { name: 'parent', description: 'd', nodes: [{ id: 'b', include: 'block' }] };
    await writeFile(join(workflowDir, 'block.yaml'), JSON.stringify(block));
    await writeFile(join(workflowDir, 'parent.yaml'), JSON.stringify(parent));

    const { workflows, errors } = await discoverWorkflowsWithConfig(cwd, async () => ({
      defaults: { loadDefaultWorkflows: false },
      commands: { folder: 'tools/cmds' },
    }));

    expect(errors).toEqual([]);
    expect(
      workflows.find(({ workflow }) => workflow.name === 'parent')?.workflow.nodes[0]
    ).toMatchObject({ source: { kind: 'inline', prompt: 'Hello from tools' } });
  });

  test('pre-resolves a command block included below nested loop_group bodies', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
    tempDirectories.push(cwd);
    const workflowDir = join(cwd, '.archon', 'workflows');
    const commandDir = join(cwd, '.archon', 'commands');
    await Promise.all([
      mkdir(workflowDir, { recursive: true }),
      mkdir(commandDir, { recursive: true }),
    ]);

    await writeFile(
      join(workflowDir, 'block.yaml'),
      JSON.stringify({
        name: 'command-block',
        description: 'Command-backed loop body block',
        inputs: { context: { required: true } },
        nodes: [{ id: 'review', command: 'body-review' }],
      })
    );
    await writeFile(
      join(workflowDir, 'parent.yaml'),
      JSON.stringify({
        name: 'parent',
        description: 'Includes a command block inside nested group bodies',
        nodes: [
          {
            id: 'group',
            loop_group: {
              until_bash: 'false',
              max_iterations: 1,
              nodes: [
                {
                  id: 'inner',
                  loop_group: {
                    until_bash: 'false',
                    max_iterations: 1,
                    nodes: [
                      {
                        id: 'block',
                        include: 'command-block',
                        with: { context: 'iteration' },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      })
    );
    await writeFile(join(commandDir, 'body-review.md'), 'Review $INPUTS.context and emit DONE.');

    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });

    expect(result.errors.filter(error => error.filename === 'parent.yaml')).toHaveLength(0);
    const parent = result.workflows.find(item => item.workflow.name === 'parent')?.workflow;
    const group = parent?.nodes.find(node => node.id === 'group') as DagNode | undefined;
    expect(group && isLoopGroupNode(group)).toBe(true);
    if (!group || !isLoopGroupNode(group)) throw new Error('expected loop_group');
    const inner = group.loop_group.nodes.find(node => node.id === 'inner') as DagNode | undefined;
    expect(inner && isLoopGroupNode(inner)).toBe(true);
    if (!inner || !isLoopGroupNode(inner)) throw new Error('expected nested loop_group');
    expect(inner.loop_group.nodes).toEqual([
      expect.objectContaining({
        id: 'block__review',
        kind: 'agent',
        source: { kind: 'inline', prompt: 'Review iteration and emit DONE.' },
      }),
    ]);
  });

  test('pre-resolves and compiles loop_group command files before include expansion', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
    tempDirectories.push(cwd);
    const workflowDir = join(cwd, '.archon', 'workflows');
    const commandDir = join(cwd, '.archon', 'commands');
    await Promise.all([
      mkdir(workflowDir, { recursive: true }),
      mkdir(commandDir, { recursive: true }),
    ]);

    await writeFile(
      join(workflowDir, 'block.yaml'),
      JSON.stringify({
        name: 'nested-block',
        description: 'Nested command scan fixture',
        nodes: [
          { id: 'seed', bash: 'echo seed' },
          {
            id: 'group',
            depends_on: ['seed'],
            loop_group: {
              until_bash: 'false',
              max_iterations: 1,
              nodes: [
                {
                  id: 'repeat',
                  loop: { command: 'nested-command', until_bash: 'false', max_iterations: 1 },
                },
              ],
            },
          },
        ],
      })
    );
    await writeFile(
      join(workflowDir, 'parent.yaml'),
      JSON.stringify({
        name: 'parent',
        description: 'Nested command scan parent',
        nodes: [{ id: 'inc', include: 'nested-block' }],
      })
    );
    await writeFile(join(commandDir, 'nested-command.md'), 'Read $seed.output and continue.');

    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });

    expect(result.errors.filter(error => error.filename === 'parent.yaml')).toHaveLength(0);
    const parent = result.workflows.find(item => item.workflow.name === 'parent')?.workflow;
    const group = parent?.nodes.find(node => node.id === 'inc__group') as DagNode | undefined;
    const repeatNode = (group && isLoopGroupNode(group) ? group.loop_group.nodes[0] : undefined) as
      | DagNode
      | undefined;
    const repeat = repeatNode && isLoopNode(repeatNode) ? repeatNode : undefined;
    const compiled = repeat?.loop
      ? (repeat.loop as typeof repeat.loop & LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND]
      : undefined;
    expect(compiled?.prompt).toBe('Read $inc__seed.output and continue.');
    expect(repeat?.loop?.command).toBe('nested-command');
  });

  test('rejects a command-body caller ref even when the parent has the same node id', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
    tempDirectories.push(cwd);
    const workflowDir = join(cwd, '.archon', 'workflows');
    const commandDir = join(cwd, '.archon', 'commands');
    await Promise.all([
      mkdir(workflowDir, { recursive: true }),
      mkdir(commandDir, { recursive: true }),
    ]);
    await writeFile(
      join(workflowDir, 'block.yaml'),
      JSON.stringify({
        name: 'leaky-block',
        description: 'Must not bind parent state',
        nodes: [{ id: 'review', command: 'leaky-command' }],
      })
    );
    await writeFile(
      join(workflowDir, 'parent.yaml'),
      JSON.stringify({
        name: 'parent',
        description: 'Has a colliding caller id',
        nodes: [
          { id: 'caller', bash: 'echo parent' },
          { id: 'inc', include: 'leaky-block', depends_on: ['caller'] },
        ],
      })
    );
    await writeFile(join(commandDir, 'leaky-command.md'), 'Use $caller.output directly.');

    const result = await discoverWorkflows(cwd, {
      loadDefaults: false,
    });

    expect(result.workflows.map(item => item.workflow.name)).not.toContain('parent');
    const message = result.errors.find(error => error.filename === 'parent.yaml')?.error;
    expect(message).toContain('command leaky-command.md');
    expect(message).toContain("'$caller.output'");
    expect(message).toContain('inputs:');
    expect(message).toContain('with:');
  });

  test.skipIf(process.platform === 'win32')(
    'fails closed when a matched project command cannot be read',
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
      tempDirectories.push(cwd);
      const workflowDir = join(cwd, '.archon', 'workflows');
      const commandDir = join(cwd, '.archon', 'commands');
      const archonHome = join(cwd, 'home');
      const homeCommandDir = join(archonHome, 'commands');
      await Promise.all([
        mkdir(workflowDir, { recursive: true }),
        mkdir(commandDir, { recursive: true }),
        mkdir(homeCommandDir, { recursive: true }),
      ]);
      await writeFile(
        join(workflowDir, 'block.yaml'),
        JSON.stringify({
          name: 'read-error-block',
          description: 'Matched command read errors must not fall through',
          nodes: [{ id: 'review', command: 'read-error-command' }],
        })
      );
      await writeFile(
        join(workflowDir, 'parent.yaml'),
        JSON.stringify({
          name: 'parent',
          description: 'Includes a command whose project file is unreadable',
          nodes: [{ id: 'inc', include: 'read-error-block' }],
        })
      );
      const projectCommandPath = join(commandDir, 'read-error-command.md');
      await writeFile(projectCommandPath, 'PROJECT body must not fall through.');
      await chmod(projectCommandPath, 0o000);
      await writeFile(
        join(homeCommandDir, 'read-error-command.md'),
        'HOME fallback must never execute.'
      );

      const originalArchonHome = process.env.ARCHON_HOME;
      process.env.ARCHON_HOME = archonHome;
      try {
        const result = await discoverWorkflows(cwd, {
          loadDefaults: false,
        });

        expect(result.workflows.map(item => item.workflow.name)).not.toContain('parent');
        const message = result.errors.find(error => error.filename === 'parent.yaml')?.error;
        expect(message).toContain("included workflow 'read-error-block'");
        expect(message).toContain("node 'review'");
        expect(message).toContain("command 'read-error-command'");
        expect(message).toContain(projectCommandPath);
        expect(message).toContain('could not be read');
        expect(message).toContain('will not fall through');
      } finally {
        if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = originalArchonHome;
        await chmod(projectCommandPath, 0o600);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    'fails closed when a higher-precedence command scope cannot be inspected',
    async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'archon-workflow-discovery-'));
      tempDirectories.push(cwd);
      const workflowDir = join(cwd, '.archon', 'workflows');
      const commandDir = join(cwd, '.archon', 'commands');
      const archonHome = join(cwd, 'home');
      const homeCommandDir = join(archonHome, 'commands');
      await Promise.all([
        mkdir(workflowDir, { recursive: true }),
        mkdir(commandDir, { recursive: true }),
        mkdir(homeCommandDir, { recursive: true }),
      ]);
      await writeFile(
        join(workflowDir, 'block.yaml'),
        JSON.stringify({
          name: 'scope-error-block',
          description: 'Scope inspection errors must not fall through',
          nodes: [{ id: 'review', command: 'scope-error-command' }],
        })
      );
      await writeFile(
        join(workflowDir, 'parent.yaml'),
        JSON.stringify({
          name: 'parent',
          description: 'Includes a command while the project scope is unreadable',
          nodes: [{ id: 'inc', include: 'scope-error-block' }],
        })
      );
      await writeFile(
        join(homeCommandDir, 'scope-error-command.md'),
        'HOME fallback must never execute.'
      );
      await chmod(commandDir, 0o000);

      const originalArchonHome = process.env.ARCHON_HOME;
      process.env.ARCHON_HOME = archonHome;
      try {
        const result = await discoverWorkflows(cwd, {
          loadDefaults: false,
        });

        expect(result.workflows.map(item => item.workflow.name)).not.toContain('parent');
        const message = result.errors.find(error => error.filename === 'parent.yaml')?.error;
        expect(message).toContain("included workflow 'scope-error-block'");
        expect(message).toContain("node 'review'");
        expect(message).toContain("command 'scope-error-command'");
        expect(message).toContain(commandDir);
        expect(message).toContain('could not inspect higher-precedence command scope');
        expect(message).toContain('will not fall through');
      } finally {
        if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
        else process.env.ARCHON_HOME = originalArchonHome;
        await chmod(commandDir, 0o700);
      }
    }
  );
});

describe('INTEG-8 packaged command resolution', () => {
  async function commandFixture() {
    const { dirname } = await import('path');
    const cwd = await mkdtemp(join(tmpdir(), 'archon-shared-command-'));
    try {
      const workflows = join(cwd, '.archon', 'workflows');
      const write = async (path: string, text: string) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text);
      };
      const pack = join(workflows, 'pack');
      const own = join(pack, 'block', 'commands', 'check.md');
      const shared = join(pack, '.shared', 'commands', 'check.md');
      const loopOwn = join(pack, 'loop', 'commands', 'check.md');
      const def = (name: string, nodes: unknown[]) =>
        JSON.stringify({ name, description: 'Commands fixture', nodes });
      await write(
        join(pack, 'block', 'block.yaml'),
        def('block', [{ id: 'check', command: 'check' }])
      );
      await write(
        join(pack, 'caller', 'caller.yaml'),
        def('caller', [{ id: 'check', include: 'block' }])
      );
      await write(
        join(pack, 'loop', 'loop.yaml'),
        def('loop', [
          { id: 'loop', loop: { command: 'check', until_bash: 'false', max_iterations: 2 } },
        ])
      );
      await write(
        join(pack, 'loop-caller', 'loop-caller.yaml'),
        def('loop-caller', [{ id: 'group', include: 'loop' }])
      );
      const roots = {
        ...liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG),
        globalWorkflows: join(cwd, 'global'),
        globalCommands: join(cwd, 'global-commands'),
      };
      const discover = () =>
        discoverWorkflows(cwd, {
          loadDefaults: false,
          sourceRoots: roots,
        });
      const { formatPackagedResourceReference } = await import('./packaged-workflow');
      const { loadCommandPrompt } = await import('./load-command-prompt');
      const { resolveCommandContentForScan } = await import('./workflow-discovery/command-scan');
      const { validateWorkflowResources } = await import('./validator');
      const name = (workflow: string) =>
        formatPackagedResourceReference({ source: 'project', pack: 'pack', workflow }, 'check');
      const load = (ref: string) => loadCommandPrompt(roots, ref);
      const scan = (ref: string) => resolveCommandContentForScan(roots, ref);
      const validate = async (workflow: Parameters<typeof validateWorkflowResources>[0]) =>
        (await validateWorkflowResources(workflow, cwd, providerRegistry)).filter(
          issue => issue.field === 'command' || issue.field === 'loop.command'
        );
      return { cwd, roots, write, own, shared, loopOwn, discover, name, load, scan, validate };
    } catch (error) {
      await removeTempTree(cwd);
      throw error;
    }
  }

  test('CHECK-24 falls back to a flat shared prompt and silently prefers the own file', async () => {
    const fixture = await commandFixture();
    try {
      const { cwd, write, own, shared, discover, name, load, scan, validate } = fixture;
      await write(shared, 'shared prompt');
      await write(join(shared, '..', 'nested', 'nested.md'), 'too deep');
      const nested = name('block').replace(/check$/, 'nested');
      expect(await load(nested)).toMatchObject({ success: false, reason: 'not_found' });

      const check = async (text: string) => {
        const { workflows, errors } = await discover();
        expect(errors).toEqual([]);
        const get = (name: string) => workflows.find(entry => entry.workflow.name === name)!;
        expect(get('caller').parseWarnings ?? []).toEqual([]);
        expect(get('caller').workflow.nodes[0]).toMatchObject({
          source: { kind: 'inline', prompt: text },
        });
        for (const [folder, expected] of [
          ['block', text],
          ['loop', 'shared prompt'],
        ]) {
          const commandFolder = expected === 'own prompt' ? folder : '.shared';
          expect(await scan(name(folder))).toEqual({
            kind: 'found',
            path: `pack/${commandFolder}/commands/check.md`,
            content: expected,
          });
          expect(await load(name(folder))).toEqual({ success: true, content: expected });
          expect(await validate(get(folder).workflow)).toEqual([]);
        }
        const loop = get('loop-caller').workflow.nodes[0];
        expect(loop?.kind).toBe('loop');
        if (!loop || !isLoopNode(loop)) throw new Error(`Expected compiled loop in ${cwd}`);
        expect((loop.loop as LoopWithCompiledCommand)[COMPILED_LOOP_COMMAND]).toEqual({
          prompt: 'shared prompt',
        });
      };
      await check('shared prompt');
      await write(own, 'own prompt');
      await check('own prompt');
    } finally {
      await removeTempTree(fixture.cwd);
    }
  });

  test('CHECK-25 shares path diagnostics and preserves the failure stage for each command form', async () => {
    const fixture = await commandFixture();
    try {
      const { write, own, shared, loopOwn, discover, name, load, validate } = fixture;
      const check = async (pattern: RegExp, reason: string) => {
        const { workflows, errors } = await discover();
        expect(errors).toHaveLength(1);
        expect(errors[0]?.filename).toBe('caller.yaml');
        expect(errors[0]?.error).toMatch(pattern);
        for (const target of ['block', 'loop', 'loop-caller']) {
          const entry = workflows.find(item => item.workflow.name === target);
          expect(entry).toBeDefined();
          expect((await validate(entry!.workflow))[0]).toMatchObject({
            level: 'error',
            message: expect.stringMatching(pattern),
          });
        }
        for (const folder of ['block', 'loop']) {
          expect(await load(name(folder))).toMatchObject({
            success: false,
            reason,
            message: expect.stringMatching(pattern),
          });
        }
      };
      await check(
        /check.*commands[\\/]check\.md.*\.shared[\\/]commands[\\/]check\.md/,
        'not_found'
      );
      await write(shared, 'shared prompt');
      await write(own, ' \n');
      await write(loopOwn, ' \n');
      // An empty command is refused when each workflow that reads it loads, with the
      // message the run gives.
      const empty = /^Command file is empty: pack[\\/](block|loop)[\\/]commands[\\/]check\.md$/;
      const { errors } = await discover();
      expect(errors.map(error => error.filename).sort()).toEqual([
        'block.yaml',
        'caller.yaml',
        'loop-caller.yaml',
        'loop.yaml',
      ]);
      for (const error of errors) {
        expect(error.error).toContain('Command file is empty: ');
      }
      for (const folder of ['block', 'loop']) {
        expect(await load(name(folder))).toMatchObject({
          success: false,
          reason: 'empty_file',
          message: expect.stringMatching(empty),
        });
      }

      const read = fs.readFile;
      const blocked = spyOn(fs, 'readFile').mockImplementation((async (file, options) => {
        if (file === own || file === loopOwn) {
          throw Object.assign(new Error('blocked prompt read'), { code: 'EACCES' });
        }
        return read(file, options);
      }) as typeof fs.readFile);
      try {
        await check(/commands[\\/]check\.md.*blocked prompt read/, 'permission_denied');
      } finally {
        blocked.mockRestore();
      }
    } finally {
      await removeTempTree(fixture.cwd);
    }
  });

  test('CHECK-27 keeps legacy repository, home and frozen bundled command precedence', async () => {
    const fixture = await commandFixture();
    try {
      const { cwd, roots, shared, write } = fixture;
      const { loadCommandPrompt } = await import('./load-command-prompt');
      const { resolveCommandContentForScan } = await import('./workflow-discovery/command-scan');
      const { validateCommand } = await import('./validator');
      const legacy = join(cwd, '.archon', 'commands', 'check.md');
      const home = join(roots.globalCommands, 'check.md');
      const bundled = join(cwd, 'frozen-defaults', 'check.md');
      const frozenRoots = {
        ...roots,
        kind: 'captured' as const,
        bundledCommands: join(cwd, 'frozen-defaults'),
        anchor: { root: cwd, digest: 'fixture', config: roots.config },
      };
      const check = async (content: string, source: typeof roots | typeof frozenRoots = roots) => {
        expect(await loadCommandPrompt(source, 'check')).toEqual({
          success: true,
          content,
        });
        expect(await resolveCommandContentForScan(source, 'check')).toEqual({
          kind: 'found',
          path: 'check.md',
          content,
        });
      };
      await write(shared, 'never a legacy command');
      await write(legacy, 'repository');
      await write(home, 'home');
      await write(bundled, 'bundled');
      await check('repository');
      expect(
        await validateCommand('check', liveSourceRoots(cwd, DEFAULT_WORKFLOW_SOURCE_CONFIG))
      ).toMatchObject({ valid: true });
      await fs.unlink(legacy);
      await check('home');
      // With the frozen default present too, home still comes first.
      await check('home', frozenRoots);
      await fs.unlink(home);
      await check('bundled', frozenRoots);
      await fs.unlink(bundled);
      expect(await resolveCommandContentForScan(roots, 'check')).toBeNull();
    } finally {
      await removeTempTree(fixture.cwd);
    }
  });
});
