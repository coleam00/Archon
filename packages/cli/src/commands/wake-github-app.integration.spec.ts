// @archon-test-isolated
/**
 * The standalone watcher on a machine whose only GitHub credential is a GitHub App: it reads
 * labels as the App and hands the labelled issue's start to an executor once. Each
 * `workflow wake` is one pass with a fresh observer, as another process makes.
 *
 * GitHub is a server in this process, which the App provider here and the real GitHub plugin in
 * its own process reach in place of api.github.com: the GitHub source serves only github.com.
 * It answers a token it minted once: tokens expire inside the refresh margin, so every read
 * mints again, as a read does after the first token has expired.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { AppNotInstalledError } from '@archon/core';
import { writeEventFiles } from '@archon/core/workflows/event-files.test-fixture';
import { getSourceGithubForgeEntry } from '@archon/paths/source-tree-paths';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import { route } from '../test-support/cli-route';
import { queuedStarts } from '../test-support/in-process-executor';
import { completedRuns, HOST, makeFixture } from '../test-support/run-ended-fixture';

// A present but empty name refuses a credential, and the fixture can only set keys.
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_URL', 'GITHUB_APP_INSTALLATION_ID'])
  delete process.env[key];

const track = trackTempRoots();
const API = 'https://api.github.com';
const REPOSITORY = '/repos/acme/widget';
let github: ReturnType<typeof Bun.serve>;
let toGitHub: { mockRestore(): void };
let waits: { mockRestore(): void };
let installed = true;
let labelledAt: string | undefined;
const minted: string[] = [];
const unused = new Set<string>();

beforeAll(() => {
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

/** A `gh` with no login first on PATH, and no directory with a real `gh.exe`, which a script cannot shadow. */
function pathWithoutLogin(directory: string): string {
  mkdirSync(directory);
  const gh = join(directory, 'gh');
  writeFileSync(
    gh,
    `#!/bin/sh\n[ "$2" = status ] && { echo '{"hosts":{}}'; exit 0; }\necho 'no oauth token found' >&2; exit 1\n`
  );
  chmodSync(gh, 0o755);
  const rest = (process.env.PATH ?? '').split(delimiter);
  return [directory, ...rest.filter(entry => !existsSync(join(entry, 'gh.exe')))].join(delimiter);
}

test('the watcher reads labels as the App, starts work once, and reports lost access', async () => {
  const fixture = await makeFixture(track, 'wake-app');
  const redirect = join(fixture.root, 'redirect.ts');
  writeFileSync(
    redirect,
    `const send = globalThis.fetch;
globalThis.fetch = (url, init) => send(String(url).replace('${API}', '${github.url.origin}'), init);
`
  );
  writeFileSync(
    join(fixture.archonHome, 'config.yaml'),
    JSON.stringify({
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
  // An event binding carries no revision, which a trigger file's does.
  const { bindingRevision: _, ...binding } = JSON.parse(
    readFileSync(fixture.fireConfig('intake', 'quick', 'pool'), 'utf8')
  ).binding as ResourceStartBindingIntent;
  await fixture.outside(async () => {
    await writeEventFiles([
      {
        sourceInstanceId: 'github',
        module: 'archon:github',
        config: { version: 1, host: 'github.com' },
        observe: { everySeconds: 60 },
        bindings: [
          {
            settings: { labellers: ['maintainer'] },
            binding: {
              ...binding,
              inputMapping: {},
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
    ]);
  });
  const env = {
    PATH: pathWithoutLogin(join(fixture.root, 'bin')),
    GITHUB_APP_ID: '123',
    GITHUB_APP_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs1', format: 'pem' })
      .toString(),
    GITHUB_APP_SLUG: 'test-app',
    TOKEN_ENCRYPTION_KEY: '',
  };
  /** One wake pass: how it went, and the starts it handed to an executor. */
  const wake = async () => {
    const before = queuedStarts().length;
    const { exitCode, stdout, stderr } = await fixture.attempt(
      route.wake,
      ['workflow', 'wake', '--json'],
      env
    );
    expect(stdout + stderr).not.toContain('ghs_wake-');
    return { exitCode, output: stdout + stderr, handedOff: queuedStarts().slice(before) };
  };

  const baseline = await wake();
  expect(baseline.exitCode, baseline.output).toBe(0);
  expect(baseline.handedOff).toEqual([]);

  labelledAt = new Date().toISOString();
  const labelled = await wake();
  expect(labelled.exitCode, labelled.output).toBe(0);
  expect(labelled.handedOff).toEqual([{ requestId: expect.any(String), hostId: HOST }]);
  await fixture.settle(env);
  completedRuns(fixture, 1);

  const replayed = await wake();
  expect(replayed.exitCode, replayed.output).toBe(0);
  expect(replayed.handedOff).toEqual([]);
  expect(minted.length).toBeGreaterThan(2);

  installed = false;
  const lost = await wake();
  expect(lost.exitCode).toBe(1);
  expect(lost.handedOff).toEqual([]);
  expect(lost.output).toContain(
    JSON.stringify(new AppNotInstalledError('acme', 'widget', 'test-app').message).slice(1, -1)
  );
  completedRuns(fixture, 1);
});
