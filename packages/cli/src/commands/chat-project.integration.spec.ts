// @archon-test-isolated
/**
 * Which project `archon chat` acts on: the registered one its folder is in, the one `--project`
 * names, or none. `chatCommand` runs with the real message handler, real git and real SQLite.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerLocalProject } from '@archon/core/handlers/register-local-project';
import { removeTempTree } from '@archon/paths/test-utils';
import { readArchonDb } from '../test-support/archon-db';
import { type CommandOutput, captureWorkflowCommandOutput } from '../test-support/command';
import { chatCommand } from './chat';
import { cliOperatorDeps } from './operator-operations';

// A suite run inside a workflow node inherits its run identity; no command here is a node.
const callerEnv = { WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '', DEFAULT_AI_ASSISTANT: '' };
const savedEnv = Object.fromEntries(Object.keys(callerEnv).map(key => [key, process.env[key]]));

let root = '';
let home = '';
const folder = (name: string): string => join(root, name);

/** A git checkout with a subfolder. */
function checkout(name: string): string {
  const path = folder(name);
  mkdirSync(join(path, 'src'), { recursive: true });
  for (const args of [
    ['init', '-q', '-b', 'main'],
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ],
  ])
    expect(Bun.spawnSync(['git', ...args], { cwd: path }).exitCode).toBe(0);
  return path;
}

beforeAll(async () => {
  Object.assign(process.env, callerEnv);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'archon-chat-project-')));
  home = folder('home');
  mkdirSync(home);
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
  return captureWorkflowCommandOutput(home, async host =>
    chatCommand(message, host, await cliOperatorDeps(host, cwd, process.env), cwd, project)
  );
}

/** The name of the project the last chat's conversation is bound to; null for none. */
function latestChatProject(): { project: string | null } | null {
  return readArchonDb(home, db =>
    db
      .query<{ project: string | null }, []>(
        `SELECT p.name AS project FROM remote_agent_conversations c
           LEFT JOIN remote_agent_codebases p ON p.id = c.codebase_id
          WHERE c.platform_conversation_id LIKE 'cli-chat-%' ORDER BY c.rowid DESC LIMIT 1`
      )
      .get()
  );
}

test("from a registered project's subfolder, the chat is on that project", async () => {
  const result = await chat('/status', join(folder('alpha'), 'src'));
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(latestChatProject()).toEqual({ project: 'alpha' });
});

test("--project selects another project over the folder's", async () => {
  const result = await chat('/status', folder('alpha'), 'beta');
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(latestChatProject()).toEqual({ project: 'beta' });
});

test('from an unregistered folder, the chat has no project and registers none', async () => {
  const result = await chat('/status', folder('outside'));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(latestChatProject()).toEqual({ project: null });
  readArchonDb(home, db => {
    const names = db
      .query<{ name: string }, []>('SELECT name FROM remote_agent_codebases ORDER BY name')
      .all();
    expect(names.map(row => row.name)).toEqual(['alpha', 'beta']);
  });
});

test('/setproject claims no choice, binds nothing and names --project', async () => {
  const result = await chat('/setproject alpha', folder('outside'));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).not.toContain('Project set to');
  expect(result.stdout).toContain('--project <id|name|key>');
  expect(latestChatProject()).toEqual({ project: null });
});
