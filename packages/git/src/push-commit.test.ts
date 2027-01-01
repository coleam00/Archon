/** `pushCommit` against `git http-backend` behind a login, as a forge serves it. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { removeTempTree } from '@archon/paths/test-utils';
import { githubTokenCredentials } from './credentials';
import { pushCommit } from './push-commit';
import { answerGitHttp, basicLogin, loginRequired } from './test-utils';

const run = promisify(execFile);
const TOKEN = 'synthetic-push-token';
let root: string;
let checkout: string;
let remote: string;
let server: ReturnType<typeof Bun.serve>;

/** The git of a person working in the fixture, with no config but the repository's own. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'empty-config'),
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return stdout.trim();
}
async function commit(cwd: string, message: string): Promise<string> {
  const author = ['-c', 'user.name=t', '-c', 'user.email=t@example.test'];
  await git(cwd, ...author, 'commit', '--quiet', '--allow-empty', '-m', message);
  return await git(cwd, 'rev-parse', 'HEAD');
}
const push = (from: string, id: string, branch: string) =>
  pushCommit({
    checkout: from,
    commit: id,
    url: new URL(`http://127.0.0.1:${String(server.port)}/team/app.git`),
    branch,
    credentials: githubTokenCredentials(TOKEN),
    signal: AbortSignal.timeout(20_000),
  });

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'archon-push-commit-'));
  checkout = join(root, 'checkout');
  remote = join(root, 'served', 'team', 'app.git');
  await writeFile(join(root, 'empty-config'), '');
  await git(root, 'init', '--quiet', '--initial-branch=main', checkout);
  await commit(checkout, 'one');
  await commit(checkout, 'two');
  await git(root, 'clone', '--quiet', '--bare', checkout, remote);
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: request => {
      const { user, password } = basicLogin(request);
      return user && password === TOKEN
        ? answerGitHttp(request, { projectRoot: join(root, 'served'), home: root, user })
        : loginRequired();
    },
  });
});
afterAll(async () => {
  await server.stop(true);
  await removeTempTree(root);
});

test('a new branch lands and no program the checkout or the operator configures runs', async () => {
  const marks = join(root, 'marks');
  await mkdir(marks);
  const program = async (name: string, answer: string): Promise<string> => {
    const path = join(root, name).replaceAll('\\', '/');
    const mark = join(marks, name).replaceAll('\\', '/');
    await writeFile(path, `#!/bin/sh\necho ran > '${mark}'\n${answer}\n`, { mode: 0o755 });
    return path;
  };
  // The remote offers signed pushes, so a checkout that signs when asked runs its signer.
  await git(remote, 'config', 'receive.certNonceSeed', 'seed');
  await git(checkout, 'config', 'core.hooksPath', root.replaceAll('\\', '/'));
  await program('pre-push', 'exit 0');
  await git(checkout, 'config', 'push.gpgSign', 'if-asked');
  await git(checkout, 'config', 'user.signingKey', 'key');
  await git(checkout, 'config', 'gpg.program', await program('signer', 'exit 1'));
  const operatorConfig = join(root, 'operator-config');
  await git(
    root,
    'config',
    '--file',
    operatorConfig,
    'core.askPass',
    await program('askpass', `echo ${TOKEN}`)
  );
  await git(
    root,
    'config',
    '--file',
    operatorConfig,
    'credential.helper',
    await program('helper', 'exit 0')
  );
  const id = await commit(checkout, 'three');

  const url = `http://127.0.0.1:${String(server.port)}/team/app.git`;
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = operatorConfig;
  try {
    // An ordinary push runs all four, and the signer's refusal then fails it.
    const plain = run('git', ['push', url, `${id}:refs/heads/plain`], {
      cwd: checkout,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    await expect(plain).rejects.toThrow();
    expect((await readdir(marks)).sort()).toEqual(['askpass', 'helper', 'pre-push', 'signer']);
    for (const name of await readdir(marks)) await Bun.file(join(marks, name)).delete();

    expect(await push(checkout, id, 'topic/new')).toEqual({ status: 'pushed' });
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
  }
  expect(await readdir(marks)).toEqual([]);
  expect(await git(remote, 'rev-parse', 'refs/heads/topic/new')).toBe(id);
});

test('a commit made in a shallow clone lands', async () => {
  const shallow = join(root, 'shallow');
  await git(
    root,
    'clone',
    '--quiet',
    '--depth=1',
    `file://${remote.replaceAll('\\', '/')}`,
    shallow
  );
  const id = await commit(shallow, 'on a shallow clone');
  expect(await push(shallow, id, 'main')).toEqual({ status: 'pushed' });
  expect(await git(remote, 'rev-parse', 'refs/heads/main')).toBe(id);
});

test('a branch the commit does not descend from is refused and stays where it is', async () => {
  const theirs = await commit(checkout, 'theirs');
  await push(checkout, theirs, 'diverged');
  await git(checkout, 'reset', '--quiet', '--hard', 'HEAD~1');
  const ours = await commit(checkout, 'ours');
  expect(await push(checkout, ours, 'diverged')).toMatchObject({
    status: 'refused',
    reason: 'rejected',
  });
  expect(await git(remote, 'rev-parse', 'refs/heads/diverged')).toBe(theirs);
});
