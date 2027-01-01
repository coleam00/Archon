// @archon-test-isolated
/**
 * The standalone watcher on a machine whose only GitHub credential is a GitHub App: it reads
 * labels as the App. GitHub is a server in this process, which the App provider here and the
 * real GitHub plugin in its own process reach in place of api.github.com: the GitHub source
 * serves only github.com. It answers a token it minted once: tokens expire inside the refresh
 * margin, so every read mints again, as a read does after the first token has expired.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppNotInstalledError } from '@archon/core';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { captureWorkflowCommand } from '../test-support/command';
import { wakeObservation } from './wake-observation';

// A present but empty name refuses a credential, and captureWorkflowCommand can only set keys.
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_URL', 'GITHUB_APP_INSTALLATION_ID'])
  delete process.env[key];

const API = 'https://api.github.com';
const REPOSITORY = '/repos/acme/widget';
let github: ReturnType<typeof Bun.serve>;
let root: string;
let toGitHub: { mockRestore(): void };
let waits: { mockRestore(): void };
let installed = true;
let labelledAt: string | undefined;
const minted: string[] = [];
const unused = new Set<string>();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'archon-wake-app-'));
  github = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: answer });
  // The App waits for a new token to spread before it believes a 401.
  waits = spyOn(Bun, 'sleep').mockImplementation(async () => undefined);
  const send = globalThis.fetch;
  toGitHub = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      (url: string | URL | Request, init?: RequestInit) =>
        send(String(url).replace(API, github.url.origin), init),
      { preconnect: send.preconnect }
    )
  );
});
afterAll(async () => {
  toGitHub.mockRestore();
  waits.mockRestore();
  await github.stop(true);
  await removeTempTree(root);
});

function answer(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname === `${REPOSITORY}/installation`)
    return installed
      ? Response.json({ id: 7 })
      : Response.json({ message: 'Not Found' }, { status: 404 });
  if (pathname === '/app/installations/7/access_tokens') {
    const token = `ghs_wake-${String(minted.length + 1)}`;
    minted.push(token);
    unused.add(token);
    const expires = new Date(Date.now() + 1000).toISOString();
    return Response.json({ token, expires_at: expires }, { status: 201 });
  }
  const token = request.headers.get('authorization')?.replace('Bearer ', '') ?? '';
  if (!installed || !unused.delete(token))
    return Response.json({ message: 'Bad credentials' }, { status: 401 });
  const label = { name: 'factory' };
  if (pathname === `${REPOSITORY}/issues/3/events`)
    return Response.json([
      {
        ...{ id: 31, event: 'labeled', created_at: labelledAt, label },
        actor: { id: 9, login: 'maintainer', type: 'User' },
      },
    ]);
  if (pathname !== `${REPOSITORY}/issues`) return Response.json({}, { status: 404 });
  const issue = {
    ...{ number: 3, title: 'Work', body: null, state: 'open', labels: [label] },
    repository_url: `${API}${REPOSITORY}`,
    html_url: 'https://github.com/acme/widget/issues/3',
    updated_at: labelledAt,
  };
  return Response.json(labelledAt === undefined ? [] : [issue]);
}

test('the watcher reads labels as the App, starts work once, and reports lost access', async () => {
  const home = join(root, 'home');
  const empty = join(root, 'empty');
  mkdirSync(home);
  mkdirSync(empty);
  const redirect = join(root, 'redirect.ts');
  writeFileSync(
    redirect,
    `const send = globalThis.fetch;
globalThis.fetch = (url, init) => send(String(url).replace('${API}', '${github.url.origin}'), init);
`
  );
  writeFileSync(
    join(home, 'config.yaml'),
    JSON.stringify({
      defaultAssistant: 'claude',
      forge: {
        plugins: [
          {
            plugin: 'github',
            command: process.execPath,
            args: ['--no-env-file', '--preload', redirect, getSourceGithubForgeEntry()],
          },
        ],
      },
    })
  );
  const env = {
    // No `gh` here; what a logged-out `gh` answers is the forge package's credential test.
    PATH: empty,
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString(),
    GITHUB_APP_SLUG: 'test-app',
    TOKEN_ENCRYPTION_KEY: '',
  };
  const result = await captureWorkflowCommand(
    home,
    async workflowHost => {
      const user = await findOrCreateUserByPlatformIdentity('cli', 'wake-app');
      await writeEventFiles(
        [
          {
            sourceInstanceId: 'github',
            module: 'archon:github',
            config: { version: 1, host: 'github.com', webhookSecretEnv: 'UNSET' },
            observe: { everySeconds: 60 },
            bindings: [
              {
                settings: { labellers: ['maintainer'] },
                binding: {
                  ...{ bindingId: 'intake', hostId: 'host', runAsUserId: user.id },
                  ...{ resource: 'repo', overlap: 'queue', inputMapping: {} },
                  launch: {
                    ...{ cwd: root, workflowName: 'stage', inputs: {} },
                    isolation: { kind: 'default' },
                  },
                  selector: {
                    kind: 'label.changed',
                    actions: ['added'],
                    repository: { host: 'github.com', path: 'acme/widget' },
                    predicates: [{ field: 'label.name', equals: 'factory' }],
                  },
                  item: { field: 'subject.number', prefix: 'issue-' },
                },
              },
            ],
          },
        ],
        join(home, 'events')
      );
      const wake = await wakeObservation(workflowHost, process.env, { kind: 'watch' });
      const start = Date.now();
      /** One pass: whether it could read, and the bindings it started work for. */
      const pass = async (seconds: number) => {
        const [report] = await wake.observer.pass(new Date(start + seconds * 1000));
        if (!report) throw new Error('the source did not observe');
        const receipts = await Promise.all(
          report.receipts.map(id => workflowHost.deps.store.getStartReceipt(id))
        );
        return {
          recorded: receipts.length,
          started: receipts.flatMap(
            receipt => receipt?.bindings.map(({ bindingId }) => bindingId) ?? []
          ),
          error: report.error ?? report.bindings[0]?.error,
        };
      };
      try {
        // The baseline is a receipt that starts nothing.
        expect(await pass(0)).toEqual({ recorded: 1, started: [], error: undefined });
        labelledAt = new Date(start + 30_000).toISOString();
        expect(await pass(61)).toMatchObject({ started: ['intake'], error: undefined });
        expect(await pass(122)).toEqual({ recorded: 0, started: [], error: undefined });
        expect(minted.length).toBeGreaterThan(2);

        installed = false;
        const lost = await pass(183);
        expect(lost.started).toEqual([]);
        expect(lost.error).toContain(
          new AppNotInstalledError('acme', 'widget', 'test-app').message
        );
      } finally {
        await wake.stop();
      }
    },
    env
  );
  expect(result.status, result.output).toBe(0);
  expect(result.output).not.toContain('ghs_wake-');
}, 30_000);
