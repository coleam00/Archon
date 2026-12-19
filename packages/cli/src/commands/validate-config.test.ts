/**
 * `archon validate` against the real config loader and real discovery, on a scratch home:
 * `validate.test.ts` mocks `@archon/core`, so these run in a process of their own.
 */
import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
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
async function setup(): Promise<{ home: string; project: string; source: string }> {
  const home = await tempDir('archon-validate-config-home-');
  process.env.ARCHON_HOME = home;
  process.env.DEFAULT_AI_ASSISTANT = '';
  registerBuiltinProviders();
  setPlatformPolicies([]);
  clearConfigCache();
  const project = await withWorkflow(await tempDir('archon-validate-config-project-'));
  const source = await withWorkflow(await tempDir('archon-validate-config-source-'));
  spyOn(stdout, 'writeStdout').mockResolvedValue(undefined);
  return { home, project, source };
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

test('validate workflows leaves a fresh home without a config.yaml, with and without a source', async () => {
  const { home, project, source } = await setup();
  expect(await validate(project)).toBe(0);
  expect(await validate(project, source)).toBe(0);
  expect(existsSync(join(home, 'config.yaml'))).toBe(false);
});

test.each([
  ['the project, without a source', false, false],
  ['the project, with a source', false, true],
  ['the source', true, true],
])(
  'a malformed config in %s fails validate workflows with the loader error and nothing else',
  async (_, inSource, withSource) => {
    const { home, project, source } = await setup();
    await malformConfig(inSource ? source : project);
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(validate(project, withSource ? source : undefined)).rejects.toThrow(
        'is not valid YAML'
      );
      expect(error).not.toHaveBeenCalled();
      expect(existsSync(join(home, 'config.yaml'))).toBe(false);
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
