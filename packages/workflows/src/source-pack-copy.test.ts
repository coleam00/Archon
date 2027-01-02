/**
 * A source pack folder read for a check (`explicitSourceRoots`) shows the files a run of it
 * copies, in real Git checkouts: what Git ignores does not pass.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { providerRegistry } from '@archon/providers';
import { validateWorkflowResources } from './validator';
import { discoverWorkflowsWithConfig } from './workflow-discovery';
import { explicitSourceRoots, liveSourceRoots, workflowSourceConfigFrom } from './workflow-source';

const track = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
const config = { defaults: { loadDefaultWorkflows: false, loadDefaultCommands: false } };
const loadConfig = async () => config;

beforeEach(async () => {
  process.env.ARCHON_HOME = track(await mkdtemp(join(tmpdir(), 'pack-copy-home-')));
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
});

const workflow = (name: string, node = 'bash: "true"') =>
  `name: ${name}\ndescription: d\nnodes:\n  - id: a\n    ${node}\n`;

/** A Git checkout of a pack `demo` holding `files`, with every file Git does not ignore staged. */
async function packFolder(files: Record<string, string>, entrypoints: Record<string, string>) {
  const dir = track(await mkdtemp(join(tmpdir(), 'pack-copy-')));
  const manifest = {
    schemaVersion: 1,
    kind: 'workflow-pack',
    name: 'demo',
    description: 'd',
    entrypoints,
  };
  for (const [path, text] of Object.entries({
    'archon-plugin.json': JSON.stringify(manifest),
    ...files,
  })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  execFileSync('git', ['-C', dir, 'init', '-q']);
  execFileSync('git', ['-C', dir, 'add', '-A']);
  return dir;
}

async function check(dir: string) {
  const roots = await explicitSourceRoots(dir, loadConfig);
  const { workflows, errors } = await discoverWorkflowsWithConfig(dir, loadConfig, roots);
  return { roots, workflows, names: workflows.map(entry => entry.workflow.name), errors };
}

/** A prompt node offering its model the named script as a tool. */
const toolNode = (script: string) =>
  `prompt: hi\n    tools:\n      look:\n        description: d\n        script: ${script}\n        input_schema: { type: object }\n        output_schema: { type: object }`;

/** The tool script errors of the one workflow that loaded. */
async function toolIssues(
  dir: string,
  roots: Awaited<ReturnType<typeof check>>['roots'],
  workflows: Awaited<ReturnType<typeof check>>['workflows']
): Promise<string[]> {
  const [entry] = workflows;
  if (entry === undefined) throw new Error('expected the tool workflow to load');
  const issues = await validateWorkflowResources(entry.workflow, dir, providerRegistry, {
    sourceRoots: roots,
  });
  return issues
    .filter(issue => issue.field === 'tools.look.script')
    .map(issue => [issue.message, issue.hint].filter(Boolean).join('\n'));
}

describe('an explicit source pack folder', () => {
  test('an ignored workflow is one load error, and still loads from a folder read live', async () => {
    const dir = await packFolder(
      {
        '.gitignore': 'hidden/\n',
        'hidden/hid.yaml': workflow('hid'),
        'ok/ok.yaml': workflow('ok'),
      },
      { hid: 'hidden/hid.yaml', ok: 'ok/ok.yaml' }
    );

    const { names, errors } = await check(dir);
    expect(names).toEqual(['ok']);
    expect(errors).toEqual([
      expect.objectContaining({ workflowName: 'hid', filename: 'hidden/hid.yaml' }),
    ]);

    const live = liveSourceRoots(dir, workflowSourceConfigFrom(config));
    const read = await discoverWorkflowsWithConfig(dir, loadConfig, live);
    expect(read.workflows.map(entry => entry.workflow.name).sort()).toEqual(['hid', 'ok']);
  });

  test('an ignored script is missing, also where it only sits beside a tracked one', async () => {
    const dir = await packFolder(
      {
        '.gitignore': 'gone.ts\ngen.js\n',
        'broken/broken.yaml': workflow('broken', 'script: gone\n    runtime: bun'),
        'broken/scripts/gone.ts': 'console.log(1)\n',
        'built/built.yaml': workflow('built', 'script: gen\n    runtime: bun'),
        'built/scripts/gen.ts': 'console.log(1)\n',
        'built/scripts/gen.js': 'console.log(1)\n',
      },
      { broken: 'broken/broken.yaml', built: 'built/built.yaml' }
    );

    const { names, errors } = await check(dir);
    expect(names).toEqual(['built']);
    expect(errors.map(error => error.workflowName)).toContain('broken');
  });

  test('an ignored script is reported with its file and remedy, the same for a tool', async () => {
    registerBuiltinProviders();
    const dir = await packFolder(
      {
        '.gitignore': 'look.ts\n',
        'node/node.yaml': workflow('node', 'script: look\n    runtime: bun'),
        'node/scripts/look.ts': 'console.log(1)\n',
        'tool/tool.yaml': workflow('tool', toolNode('look')),
        'tool/scripts/look.ts': 'console.log(1)\n',
      },
      { node: 'node/node.yaml', tool: 'tool/tool.yaml' }
    );

    const { roots, workflows, errors } = await check(dir);
    const ignored = (folder: string) =>
      `Git ignores ${join(dir, folder, 'scripts', 'look.ts').replaceAll('\\', '/')}, so a run of this folder leaves it out. Remove the ignore rule, or add the file with git add -f.`;
    expect(errors.map(error => error.error)).toEqual([ignored('node')]);
    expect(await toolIssues(dir, roots, workflows)).toEqual([ignored('tool')]);
  });

  test('two ignored files of one script name are reported as missing, not as a crash', async () => {
    const dir = await packFolder(
      {
        '.gitignore': 'look.*\n',
        'node/node.yaml': workflow('node', 'script: look\n    runtime: bun'),
        'node/scripts/look.ts': 'console.log(1)\n',
        'node/scripts/look.js': 'console.log(1)\n',
      },
      { node: 'node/node.yaml' }
    );

    const { errors } = await check(dir);
    expect(errors.map(error => error.error)).toEqual([
      "Named script 'look' was not found in demo/node/scripts/ or demo/.shared/scripts/. A script Git ignores counts as missing: a run leaves it out.",
    ]);
  });

  // A link to itself: the run copy leaves it out, and reading it fails with ELOOP.
  test.skipIf(process.platform === 'win32')(
    'another failure to read an ignored script is reported as it is, not as missing',
    async () => {
      registerBuiltinProviders();
      const dir = await packFolder(
        {
          '.gitignore': 'look.ts\n',
          'node/node.yaml': workflow('node', 'script: look\n    runtime: bun'),
          'tool/tool.yaml': workflow('tool', toolNode('look')),
        },
        { node: 'node/node.yaml', tool: 'tool/tool.yaml' }
      );
      for (const folder of ['node', 'tool']) {
        await mkdir(join(dir, folder, 'scripts'), { recursive: true });
        await symlink('look.ts', join(dir, folder, 'scripts', 'look.ts'));
      }

      const { roots, workflows, errors } = await check(dir);
      expect(errors.map(error => [error.errorType, error.error])).toEqual([
        ['read_error', expect.stringMatching(/^Script discovery failed: ELOOP/)],
      ]);
      await expect(toolIssues(dir, roots, workflows)).rejects.toThrow('ELOOP');
    }
  );

  test('a script that is not in the pack is reported alike for a node and a tool', async () => {
    registerBuiltinProviders();
    const dir = await packFolder(
      {
        'node/node.yaml': workflow('node', 'script: gone\n    runtime: bun'),
        'tool/tool.yaml': workflow('tool', toolNode('gone')),
      },
      { node: 'node/node.yaml', tool: 'tool/tool.yaml' }
    );

    const { roots, workflows, errors } = await check(dir);
    const missing = (folder: string) =>
      `Named script 'gone' was not found in demo/${folder}/scripts/ or demo/.shared/scripts/. A script Git ignores counts as missing: a run leaves it out.`;
    expect(errors.map(error => error.error)).toEqual([missing('node')]);
    expect(await toolIssues(dir, roots, workflows)).toEqual([missing('tool')]);
  });

  test('an ignored pack declaration loads no workflow of the pack', async () => {
    const dir = await packFolder(
      { '.gitignore': '.pack/\n', '.pack/pack.yaml': '{}\n', 'ok/ok.yaml': workflow('ok') },
      { ok: 'ok/ok.yaml' }
    );

    const { names, errors } = await check(dir);
    expect(names).toEqual([]);
    expect(errors.map(error => error.filename)).toEqual(['.pack/pack.yaml']);
  });

  test('validation fails an ignored tool script, and passes an ignored prompt a run does copy', async () => {
    registerBuiltinProviders();
    const dir = await packFolder(
      {
        '.gitignore': 'look.ts\nask.md\n',
        'ok/ok.yaml': workflow(
          'ok',
          'command: ask\n    tools:\n      look:\n        description: d\n        script: look\n        input_schema: { type: object }\n        output_schema: { type: object }'
        ),
        'ok/commands/ask.md': 'Ask.\n',
        'ok/scripts/look.ts': 'console.log(1)\n',
      },
      { ok: 'ok/ok.yaml' }
    );

    const { roots, workflows } = await check(dir);
    const [entry] = workflows;
    if (entry === undefined) throw new Error('expected the workflow to load');
    const issues = await validateWorkflowResources(entry.workflow, dir, providerRegistry, {
      sourceRoots: roots,
    });
    const fields = issues.filter(issue => issue.level === 'error').map(issue => issue.field);
    expect(fields).toContain('tools.look.script');
    expect(fields).not.toContain('command');
  });
});
