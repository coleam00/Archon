// @archon-test-isolated
/**
 * Which project `archon chat` acts on: the registered one its folder is in, the one `--project`
 * names, or none. `chatCommand` runs with the real message handler, real git and real SQLite;
 * a started run is recorded and handed off, and never executed or followed.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import type { RunStarted } from '@archon/core/operations/run-start-operation';
import { removeTempTree } from '@archon/paths/test-utils';
import { readArchonDb } from '../test-support/archon-db';
import { type CommandOutput, captureWorkflowCommandOutput } from '../test-support/command';
import '../test-support/in-process-executor';

const followed: RunStarted[] = [];
mock.module('./workflow-run-follow', () => ({
  followStartedRun: async (_host: unknown, start: RunStarted): Promise<number> => {
    followed.push(start);
    return 0;
  },
}));

import { chatCommand } from './chat';
import { cliOperatorDeps } from './operator-operations';

// A suite run inside a workflow node inherits its run identity; no command here is a node.
const callerEnv = { WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '', DEFAULT_AI_ASSISTANT: '' };
const savedEnv = Object.fromEntries(Object.keys(callerEnv).map(key => [key, process.env[key]]));

let root = '';
let home = '';
const folder = (name: string): string => join(root, name);

/** Write a one-node workflow into `dir`. */
function writeWorkflow(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.yaml`),
    `name: ${name}\ndescription: ${name}\nmutates_checkout: false\nworktree:\n  enabled: false\nnodes:\n  - id: done\n    bash: echo done\n`
  );
}

/** A git checkout with one workflow, `<name>-only`, and a subfolder. */
function checkout(name: string): string {
  const path = folder(name);
  writeWorkflow(join(path, '.archon', 'workflows'), `${name}-only`);
  mkdirSync(join(path, 'src'));
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init'],
  ])
    expect(Bun.spawnSync(['git', ...args], { cwd: path }).exitCode).toBe(0);
  return path;
}

beforeAll(async () => {
  Object.assign(process.env, callerEnv);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-chat-project-')));
  home = folder('home');
  writeWorkflow(join(home, 'workflows'), 'everywhere');
  // Creating a conversation records its assistant; no case here calls one.
  writeFileSync(join(home, 'config.yaml'), 'defaultAssistant: claude\n');
  checkout('outside');
  const added = await captureWorkflowCommandOutput(home, async host => {
    for (const name of ['alpha', 'beta'])
      await registerLocalProject(host.records.codebases, { path: checkout(name), name });
  });
  expect(added.exitCode, added.stderr).toBe(0);
});

afterAll(async () => {
  await removeTempTree(root);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
});

function chat(message: string, cwd: string, project?: string): Promise<CommandOutput> {
  followed.length = 0;
  return captureWorkflowCommandOutput(home, async host =>
    chatCommand(message, host, await cliOperatorDeps(host, cwd, process.env), cwd, project)
  );
}

/** The workflow and project name of the one run the last chat started. */
function startedRun(): { workflow: string; project: string } | null {
  expect(followed).toHaveLength(1);
  return readArchonDb(home, db =>
    db
      .query<{ workflow: string; project: string }, [string]>(
        `SELECT r.workflow_name AS workflow, c.name AS project
           FROM remote_agent_workflow_runs r JOIN remote_agent_codebases c ON c.id = r.codebase_id
          WHERE r.id = ?`
      )
      .get(String(followed[0]?.runId))
  );
}

/** The project the last chat's conversation is bound to. */
function latestChatProject(): { codebase_id: string | null } | null {
  return readArchonDb(home, db =>
    db
      .query<{ codebase_id: string | null }, []>(
        `SELECT codebase_id FROM remote_agent_conversations
          WHERE platform_conversation_id LIKE 'cli-chat-%' ORDER BY rowid DESC LIMIT 1`
      )
      .get()
  );
}

test("from a registered project's subfolder, starts that project's workflow", async () => {
  const result = await chat('/workflow run alpha-only', join(folder('alpha'), 'src'));
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(startedRun()).toEqual({ workflow: 'alpha-only', project: 'alpha' });
});

test("--project selects another project over the folder's", async () => {
  const result = await chat('/workflow run beta-only', folder('alpha'), 'beta');
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(startedRun()).toEqual({ workflow: 'beta-only', project: 'beta' });
});

// A project's own workflow is not found without a project; one in Archon's home is, and the
// chat then asks which project to run it on.
test.each([
  ['outside-only', 'not found'],
  ['everywhere', 'Which project'],
])(
  'from an unregistered folder, /workflow run %s stays without a project and names --project',
  async (workflow, reply) => {
    const result = await chat(`/workflow run ${workflow}`, folder('outside'));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(followed).toHaveLength(0);
    expect(result.stdout).toContain(reply);
    expect(result.stdout).toContain('--project <id|name|key>');
    expect(result.stdout).not.toContain('/setproject');
    expect(result.stdout).not.toContain('Reply with');
    expect(latestChatProject()).toEqual({ codebase_id: null });
    readArchonDb(home, db => {
      const names = db
        .query<{ name: string }, []>('SELECT name FROM remote_agent_codebases ORDER BY name')
        .all();
      expect(names.map(row => row.name)).toEqual(['alpha', 'beta']);
    });
  }
);

test('from an unregistered folder, /init names --project and creates nothing', async () => {
  const archonFolder = join(folder('outside'), '.archon');
  const before = readdirSync(archonFolder);
  const result = await chat('/init', folder('outside'));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('--project <id|name|key>');
  expect(result.stdout).not.toContain('/setproject');
  expect(readdirSync(archonFolder)).toEqual(before);
});

test('/setproject claims no choice, binds nothing and names --project', async () => {
  const result = await chat('/setproject alpha', folder('outside'));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('Project set to');
  expect(result.stdout).toContain('--project <id|name|key>');
  expect(latestChatProject()).toEqual({ codebase_id: null });
});
