/**
 * `archon validate` against the real config loader and real discovery, on a scratch home:
 * `validate.test.ts` mocks `@archon/core`, so these run in a process of their own.
 */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearConfigCache } from '@archon/core/config/config-loader';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { trackTempRoots } from '@archon/paths/test-utils';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import * as stdout from '../utils/stdout';
import { validateCommandsCommand, validateWorkflowsCommand } from './validate';

const tempRoots = trackTempRoots();
const previousHome = process.env.ARCHON_HOME;
const previousAssistant = process.env.DEFAULT_AI_ASSISTANT;

afterEach(() => {
  if (previousHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previousHome;
  if (previousAssistant === undefined) delete process.env.DEFAULT_AI_ASSISTANT;
  else process.env.DEFAULT_AI_ASSISTANT = previousAssistant;
  clearConfigCache();
  mock.restore();
});

async function tempDir(prefix: string): Promise<string> {
  return tempRoots(await mkdtemp(join(tmpdir(), prefix)));
}

/** A fresh, empty ARCHON_HOME, and a project holding one valid workflow `t`. */
async function setup(): Promise<{ project: string; source: string }> {
  process.env.ARCHON_HOME = await tempDir('archon-validate-config-home-');
  process.env.DEFAULT_AI_ASSISTANT = '';
  registerBuiltinProviders();
  setPlatformPolicies([]);
  clearConfigCache();
  const project = await withWorkflow(await tempDir('archon-validate-config-project-'));
  const source = await withWorkflow(await tempDir('archon-validate-config-source-'));
  spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
  return { project, source };
}

async function withWorkflow(dir: string): Promise<string> {
  await mkdir(join(dir, '.archon', 'workflows'), { recursive: true });
  await writeFile(
    join(dir, '.archon', 'workflows', 't.yaml'),
    'name: t\ndescription: one bash node\nnodes:\n  - id: run\n    bash: "true"\n'
  );
  return dir;
}

async function malformConfig(dir: string): Promise<void> {
  await writeFile(join(dir, '.archon', 'config.yaml'), 'defaults: [\n');
}

const validate = (project: string, source?: string) =>
  validateWorkflowsCommand(project, 't', true, process.env, project, source);

test.each([
  ['the project, without a source', false, false],
  ['the project, with a source', false, true],
  ['the source', true, true],
])(
  'a malformed config in %s fails validate workflows with the loader error and nothing else',
  async (_, inSource, withSource) => {
    const { project, source } = await setup();
    await malformConfig(inSource ? source : project);
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(validate(project, withSource ? source : undefined)).rejects.toThrow(
        'is not valid YAML'
      );
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  }
);

test('a malformed project config fails validate commands with the loader error', async () => {
  const { project } = await setup();
  await malformConfig(project);
  await expect(validateCommandsCommand(project)).rejects.toThrow('is not valid YAML');
});

test.each<[string, { pack: string; from?: string; asSource?: boolean; name?: string }]>([
  ['the pack is the project', { pack: '.' }],
  ['the command runs inside the pack', { pack: '.', from: 'plan' }],
  ['the pack is the workflow source', { pack: '.', asSource: true }],
  ['the pack is under .archon/workflows', { pack: '.archon/workflows/kit' }],
  ['another workflow is asked for', { pack: '.', name: 't' }],
])(
  'a broken manifest gives one report when %s',
  async (_, { pack, from = '.', asSource, name }) => {
    const { project, source } = await setup();
    const root = asSource ? source : project;
    const manifest = join(root, pack, 'archon-plugin.json');
    await mkdir(join(root, pack, 'plan'), { recursive: true });
    // It has no name.
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        description: 'd',
        entrypoints: { plan: 'plan/plan.yaml' },
      })
    );
    expect(
      await validateWorkflowsCommand(
        project,
        name,
        true,
        process.env,
        join(project, from),
        asSource ? source : undefined
      )
    ).toBe(1);
    const { results } = JSON.parse(String(spyOn(stdout, 'writeStdout').mock.calls[0]?.[0])) as {
      results: { issues: { message: string }[] }[];
    };
    const reports = results
      .flatMap(({ issues }) => issues)
      .filter(({ message }) => message.includes('archon-plugin.json'));
    expect(reports).toHaveLength(1);
  }
);

test('a workflow Git ignores in a source pack folder fails validate workflows', async () => {
  const { project } = await setup();
  const pack = await tempDir('archon-validate-config-pack-');
  await writeFile(
    join(pack, 'archon-plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'demo',
      description: 'd',
      compatibility: { archon: '>=0.1.0' },
      entrypoints: { t: 'hidden/t.yaml' },
    })
  );
  await mkdir(join(pack, 'hidden'));
  await writeFile(
    join(pack, 'hidden', 't.yaml'),
    'name: t\ndescription: one bash node\nnodes:\n  - id: run\n    bash: "true"\n'
  );
  execFileSync('git', ['-C', pack, 'init', '-q']);
  expect(await validate(project, pack)).toBe(0);

  await writeFile(join(pack, '.gitignore'), 'hidden/\n');
  expect(await validate(project, pack)).toBe(1);
});
