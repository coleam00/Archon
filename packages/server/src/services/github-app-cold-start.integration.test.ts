// @archon-test-isolated
/**
 * A real server, started cold in GitHub App mode with no `gh` login, drains a queued start
 * whose script node reads a pull request and its checks through `archon:script`'s `forge`.
 *
 * GitHub is a stub that `GITHUB_URL` names, so the App's own token requests run. The forge
 * plugin is a script that records the token each call was given. Its host is written without
 * the stub's port: the credential then comes through the run's `gh` shim and the server's
 * credential source, as it does for github.com.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { createWorkflowStore } from '@archon/core/workflows/store-adapter';
import { removeTempTree } from '@archon/paths/test-utils';

const USER_ID = '22222222-2222-4222-8222-222222222222';
const HOST_ID = 'cold-start-host';
const REPO = { host: '127.0.0.1', path: 'fixture-owner/fixture-repo' };
const REVISION = 'b'.repeat(40);
const INHERITED_ENV = ['ARCHON_HOME', 'DATABASE_URL'];
const originalEnv = Object.fromEntries(INHERITED_ENV.map(key => [key, process.env[key]]));
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();

let root = '';
let server: { child: ChildProcess; exited: Promise<void> } | undefined;
let github: ReturnType<typeof Bun.serve>;
/** The installation tokens the stub GitHub issued, and the repositories each was asked for. */
let minted: { token: string; repositories: unknown }[] = [];

beforeAll(() => {
  github = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answerGitHub });
});
afterAll(() => github.stop(true));

async function answerGitHub(request: Request): Promise<Response> {
  const route = `${request.method} ${new URL(request.url).pathname}`;
  if (route === `GET /api/v3/repos/${REPO.path}/installation`) return Response.json({ id: 42 });
  if (route !== 'POST /api/v3/app/installations/42/access_tokens')
    return Response.json({ message: `Unexpected request ${route}` }, { status: 404 });
  const { repositories } = (await request.json()) as { repositories?: unknown };
  // `ghs_`: the gh shim refreshes only installation tokens, which it knows by that prefix.
  const token = `ghs_stub-${String(minted.length + 1)}`;
  minted.push({ token, repositories });
  // Expires inside the refresh margin, so the shim's request is answered by a new token.
  const expires = new Date(Date.now() + 1000).toISOString();
  return Response.json({ token, expires_at: expires }, { status: 201 });
}

const CONNECT = 'Connect your fixture identity.';

const pluginSource = (calls: string): string => `
import { appendFileSync } from 'node:fs';
const plugin = { name: 'github', version: '1.0.0' };
if (process.argv.includes('metadata')) {
  console.log(JSON.stringify({
    protocol: 1, ...plugin, forge: 'github', hosts: ['${REPO.host}'],
    capabilities: ['resolve', 'pr.view', 'checks.state'],
    token_env: ['GH_TOKEN', 'GITHUB_TOKEN'],
    remedies: { no_credential: '${CONNECT}' },
  }));
  process.exit(0);
}
const { operationId, op, selector, ref = selector?.ref } = await Bun.stdin.json();
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ op, token: process.env.ARCHON_FORGE_TOKEN }) + '\\n');
const checks = { units: [], summary: { state: 'none', counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 } } };
const value = op === 'checks.state'
  ? { ref, revision: '${REVISION}', ...checks, required: null }
  : {
      title: 'Known change', body: '',
      pr: {
        schemaVersion: 1, repo: ref.repo, number: ref.number, url: 'http://${REPO.host}/pull/7',
        head: 'feature', base: 'dev', is_draft: false, state: 'open', head_repo: ref.repo,
        head_revision: '${REVISION}', base_revision: '${'c'.repeat(40)}', maintainer_can_modify: null,
      },
    };
console.log(JSON.stringify({ operationId, ok: true, result: { op, value } }));
`;

const workflowSource = (answer: string): string => `name: follow-up
description: Reads a pull request and its checks.
mutates_checkout: false
nodes:
  - id: read
    runtime: bun
    script: |
      import { forge, ForgeError } from 'archon:script';
      const ref = ${JSON.stringify({ repo: REPO, number: 7 })};
      let answer;
      try {
        const view = await forge('pr.view', { selector: { kind: 'number', ref } });
        const checks = await forge('checks.state', { ref });
        answer = { title: view.title, checksAt: checks.revision };
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        answer = { refused: error.kind, message: error.message };
      }
      await Bun.write(${JSON.stringify(answer)}, JSON.stringify(answer));
`;

beforeEach(async () => {
  minted = [];
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-app-cold-start-')));
  const home = join(root, 'home');
  const project = join(root, 'project');
  await mkdir(home);
  await mkdir(join(root, 'bin'));
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  const plugin = join(root, 'forge-plugin.ts');
  await writeFile(plugin, pluginSource(join(root, 'forge-calls')));
  await writeFile(
    join(home, 'config.yaml'),
    'defaultAssistant: claude\nforge:\n  scanPath: false\n  plugins:\n    - plugin: github\n' +
      `      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}]\n`
  );
  await writeFile(
    join(project, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultWorkflows: false\n'
  );
  await writeFile(
    join(project, '.archon', 'workflows', 'follow-up.yaml'),
    workflowSource(join(root, 'answer.json'))
  );
  // Stands for a `gh` nobody signed in to, ahead of any the machine has.
  await writeFile(join(root, 'bin', 'gh'), '#!/bin/sh\n[ -n "$GH_TOKEN" ]\n', { mode: 0o755 });
  expect(await Bun.spawn(['git', 'init', '-q'], { cwd: project }).exited).toBe(0);

  process.env.ARCHON_HOME = home;
  delete process.env.DATABASE_URL;
  resetDatabase();
  await getDatabase().query(
    "INSERT INTO remote_agent_users (id, display_name) VALUES ($1, 'Trigger actor')",
    [USER_ID]
  );
  await getDatabase().query(
    `INSERT INTO remote_agent_codebases (id, name, repository_url, default_cwd, ai_assistant_type)
     VALUES ($1, $2, $3, $4, 'claude')`,
    [randomUUID(), REPO.path, `${github.url.origin}/${REPO.path}`, project]
  );
  const receiptId = randomUUID();
  await createWorkflowStore().acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: 'fixture',
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      sourceActor: null,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'follow-up',
        bindingRevision: null,
        hostId: HOST_ID,
        runAsUserId: USER_ID,
        resource: 'repo:fixture',
        overlap: 'queue',
        launch: {
          cwd: project,
          workflowName: 'follow-up',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  });
});

afterEach(async () => {
  server?.child.kill('SIGKILL');
  await server?.exited;
  server = undefined;
  await closeDatabase();
  for (const [key, value] of Object.entries(originalEnv))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  await removeTempTree(root);
});

/** Start the server and wait for the queued start's run to end. */
async function serveUntilRunEnds(env: NodeJS.ProcessEnv = {}): Promise<{
  status: string;
  answer: unknown;
  forgeCalls: { op: string; token: string }[];
}> {
  const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures/discovery-server.ts')], {
    cwd: join(root, 'home'),
    stdio: ['ignore', 'pipe', 'pipe'],
    // Built from nothing: an inherited credential or run variable would answer for the App.
    env: {
      PATH: `${join(root, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      HOME: root,
      TMPDIR: tmpdir(),
      GH_CONFIG_DIR: join(root, 'gh'),
      ARCHON_HOME: join(root, 'home'),
      ARCHON_TRIGGER_HOST: HOST_ID,
      ARCHON_TELEMETRY_DISABLED: '1',
      HOST: '127.0.0.1',
      GITHUB_URL: github.url.origin,
      GITHUB_APP_ID: '123',
      GITHUB_APP_PRIVATE_KEY: privateKey,
      ...env,
    },
  });
  server = { child, exited: new Promise(resolve => child.once('exit', () => resolve())) };
  let output = '';
  child.stdout.on('data', chunk => (output += String(chunk)));
  child.stderr.on('data', chunk => (output += String(chunk)));

  const deadline = Date.now() + 30_000;
  for (;;) {
    const { rows } = await getDatabase().query<{ status: string }>(
      `SELECT status FROM remote_agent_workflow_runs
       WHERE status IN ('completed', 'failed', 'cancelled')`
    );
    const status = rows[0]?.status;
    const answer = join(root, 'answer.json');
    if (status !== undefined) {
      if (!existsSync(answer)) throw new Error(`The run ended ${status} unread:\n${output}`);
      const calls = join(root, 'forge-calls');
      return {
        status,
        answer: JSON.parse(readFileSync(answer, 'utf8')),
        forgeCalls: existsSync(calls)
          ? readFileSync(calls, 'utf8')
              .trim()
              .split('\n')
              .map(line => JSON.parse(line) as { op: string; token: string })
          : [],
      };
    }
    if (child.exitCode !== null || Date.now() >= deadline)
      throw new Error(`The queued start's run did not end:\n${output}`);
    await Bun.sleep(25);
  }
}

// The gh shim and the stand-in gh are POSIX scripts.
const posixTest = test.skipIf(process.platform === 'win32');

posixTest(
  'a start a cold server drains reads a pull request and its checks as the App',
  async () => {
    const run = await serveUntilRunEnds();
    expect(run.answer).toEqual({ title: 'Known change', checksAt: REVISION });
    expect(run.status).toBe('completed');
    expect(run.forgeCalls.map(call => call.op)).toEqual(['pr.view', 'checks.state']);
    const issued = minted.map(mint => mint.token);
    for (const { token } of run.forgeCalls) expect(issued).toContain(token);
    // The run's own repository and no other.
    for (const { repositories } of minted) expect(repositories).toEqual(['fixture-repo']);
  },
  60_000
);

posixTest(
  'with per-user GitHub on, a start run as a user who has not connected gets no App token',
  async () => {
    const run = await serveUntilRunEnds({ TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32) });
    // The script's error says how to fix it, in the plugin's words.
    expect(run.answer).toMatchObject({
      refused: 'no_credential',
      message: expect.stringContaining(CONNECT),
    });
    expect(run.forgeCalls).toEqual([]);
  },
  60_000
);
