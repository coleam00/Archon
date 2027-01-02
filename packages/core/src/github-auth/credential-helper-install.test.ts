// @archon-test-isolated
/**
 * Installer writes stay inside a temporary ARCHON_HOME. Unit tests spy on git
 * configuration; protocol tests run real Git and the installed shell helper.
 * The packaging test checks that source and compiled installs share the asset.
 */
import { GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { cp, mkdtemp, readFile, writeFile, mkdir, stat, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as git from '@archon/git';
import { parseGitHubHost } from '@archon/git';
import { skipCompiledBinaryTests, trackTempRoots } from '@archon/paths/test-utils';
import {
  archonCredentialHelperEnv,
  credentialHelperCommand,
} from '@archon/git/credential-helper-env';
import {
  formatGitCredential,
  hashGitCredentialSecret,
  newGitCredential,
} from '@archon/workflows/run-git-credential-binding';
import {
  installCredentialHelper,
  installCredentialHelperScript,
} from './credential-helper-install';
import { OutsideTokenReachError } from './errors';
import { createGitCredentialHandler } from './git-credential-source';
import { credentialHelperScript } from './credential-helper-script';

const trackTempRoot = trackTempRoots();
const realExecFileAsync = git.execFileAsync;

async function runHelper(
  command: string[],
  input: string,
  env: NodeJS.ProcessEnv
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(command, {
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  child.stdin.write(input);
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

/** A run credential as the helper forwards it; the server checks it, not the helper. */
const CREDENTIAL = `0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b.${'a'.repeat(64)}`;

describe('installCredentialHelper', () => {
  let archonHome: string;
  let originalArchonHome: string | undefined;
  let execSpy: ReturnType<typeof spyOn<typeof git, 'execFileAsync'>>;

  beforeEach(async () => {
    originalArchonHome = process.env.ARCHON_HOME;
    archonHome = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-credhelper-')));
    process.env.ARCHON_HOME = archonHome;
    execSpy = spyOn(git, 'execFileAsync').mockImplementation(async () => ({
      stdout: '',
      stderr: '',
    }));
  });

  afterEach(async () => {
    execSpy.mockRestore();
    if (originalArchonHome === undefined) {
      delete process.env.ARCHON_HOME;
    } else {
      process.env.ARCHON_HOME = originalArchonHome;
    }
  });

  /**
   * POSIX ONLY. Windows has no execute permission bit — Node reports 0o666 for
   * every regular file there, so `mode & 0o111` is unconditionally 0 and the
   * assertion cannot hold. Asserting it unguarded is what turned windows-latest
   * red on the first push of #2307; scoping it as its own skipped test makes
   * the platform dependency visible in the run output rather than hidden inside
   * an `if` in a longer test.
   *
   * Pins the outcome of the explicit chmod after the bundled text is written.
   */
  test.skipIf(process.platform === 'win32')(
    'installed helper is executable (POSIX only)',
    async () => {
      const result = await installCredentialHelper('/tmp/some-worktree');
      expect(result.kind).toBe('installed');

      const helperPath = join(archonHome, 'bin', 'git-credential-archon');
      const mode = (await stat(helperPath)).mode & 0o777;
      expect(mode & 0o111).not.toBe(0);
    }
  );

  test('replaces an outdated helper, and registers it on a worktree once it is current', async () => {
    const binDir = join(archonHome, 'bin');
    await mkdir(binDir, { recursive: true });
    const helperPath = join(binDir, 'git-credential-archon');
    await writeFile(helperPath, '#!/bin/sh\n# pre-existing\n', { mode: 0o755 });

    expect((await installCredentialHelper('/tmp/another-worktree')).kind).toBe('installed');
    expect(await readFile(helperPath, 'utf8')).toBe(credentialHelperScript);
    // Every cloned worktree needs its own config entry, even when the helper is current.
    execSpy.mockClear();
    expect((await installCredentialHelper('/tmp/third-worktree')).kind).toBe('installed');
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining([
        resolve('/tmp/third-worktree'),
        'credential.https://github.com.helper',
      ]),
      expect.anything()
    );
  });

  test('registers a current helper while another process holds it open', async () => {
    expect((await installCredentialHelper('/tmp/some-worktree')).kind).toBe('installed');
    const helperPath = join(archonHome, 'bin', 'git-credential-archon');
    const installedFile = (await stat(helperPath)).ino;
    const runningHelper = await open(helperPath, 'r');
    try {
      expect((await installCredentialHelper('/tmp/another-worktree')).kind).toBe('installed');
    } finally {
      await runningHelper.close();
    }
    expect((await stat(helperPath)).ino).toBe(installedFile);
  });

  // Windows refuses to rename over an open file, so only POSIX can upgrade a running helper.
  test.skipIf(process.platform === 'win32')(
    'upgrades an outdated helper without changing a running copy (POSIX only)',
    async () => {
      const binDir = join(archonHome, 'bin');
      await mkdir(binDir, { recursive: true });
      const helperPath = join(binDir, 'git-credential-archon');
      await writeFile(helperPath, '#!/bin/sh\n# pre-existing\n', { mode: 0o755 });

      const runningHelper = await open(helperPath, 'r');
      try {
        expect((await installCredentialHelper('/tmp/another-worktree')).kind).toBe('installed');
        expect(await runningHelper.readFile('utf8')).toBe('#!/bin/sh\n# pre-existing\n');
      } finally {
        await runningHelper.close();
      }
      expect(await readFile(helperPath, 'utf8')).toBe(credentialHelperScript);
    }
  );

  test('overlapping installs on one repository all succeed', async () => {
    execSpy.mockRestore();
    const repoPath = join(archonHome, 'shared-repo');
    await git.execFileAsync('git', ['init', repoPath]);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => installCredentialHelper(repoPath))
    );
    expect(results.filter(result => result.kind === 'failed')).toEqual([]);
  });

  test('simultaneous installs configure each distinct repository', async () => {
    execSpy.mockRestore();
    const repoPaths = [join(archonHome, 'first-repo'), join(archonHome, 'second-repo')];
    for (const repoPath of repoPaths) {
      await git.execFileAsync('git', ['init', repoPath]);
    }

    const results = await Promise.all(repoPaths.map(repoPath => installCredentialHelper(repoPath)));
    expect(results.map(result => result.kind)).toEqual(['installed', 'installed']);

    const helperPath = join(archonHome, 'bin', 'git-credential-archon');
    for (const repoPath of repoPaths) {
      const { stdout: helper } = await git.execFileAsync('git', [
        '-C',
        repoPath,
        'config',
        '--local',
        '--get',
        'credential.https://github.com.helper',
      ]);
      expect(helper.trim()).toBe(`!'${helperPath.replaceAll("'", "'\"'\"'")}'`);
      const { stdout: useHttpPath } = await git.execFileAsync('git', [
        '-C',
        repoPath,
        'config',
        '--local',
        '--get',
        'credential.https://github.com.useHttpPath',
      ]);
      expect(useHttpPath.trim()).toBe('true');
    }
  });

  test.each([
    ['the helper registration', 'credential.https://github.com.helper'],
    ['the path configuration', 'credential.https://github.com.useHttpPath'],
    ['listing remote URLs', '--get-regexp'],
  ])('returns failed instead of throwing when %s fails', async (_step, arg) => {
    execSpy.mockImplementation(async (_file, args) => {
      if (args.includes(arg)) throw new Error('git step failed');
      return { stdout: '', stderr: '' };
    });
    const result = await installCredentialHelper('/tmp/some-worktree');
    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') throw new Error('unreachable');
    expect(result.error.message).toBe('git step failed');
  });

  test('an unusable ARCHON_HOME fails each queued install instead of rejecting', async () => {
    process.env.ARCHON_HOME = 'undefined';
    const failed = installCredentialHelper('/tmp/some-worktree');
    const queued = installCredentialHelper('/tmp/some-worktree');

    expect((await failed).kind).toBe('failed');
    expect((await queued).kind).toBe('failed');
  });

  test('returns failed when rewriting a remote URL fails', async () => {
    const pat = 'ghp_stalePersonalAccessToken';
    execSpy.mockImplementation(async (_file, args) => {
      if (args.includes('--get-regexp')) {
        return {
          stdout: `remote.origin.url\nhttps://x-access-token:${pat}@github.com/owner/repo.git\0`,
          stderr: '',
        };
      }
      if (args.includes('--replace-all')) {
        // Git's failure message repeats the command line.
        throw new Error(`Command failed: git ${args.join(' ')}`);
      }
      return { stdout: '', stderr: '' };
    });
    const result = await installCredentialHelper('/tmp/some-worktree');
    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') throw new Error('unreachable');
    expect(result.error.message).toContain('Failed to rewrite remote.origin.url');
  });

  for (const key of ['remote.origin.url', 'remote.origin.pushurl']) {
    for (const failAt of [1, 2]) {
      test(`failed rewrite ${failAt} preserves every ${key} destination without exposing credentials`, async () => {
        const repoPath = join(archonHome, 'repo');
        const run = (...args: string[]) => realExecFileAsync('git', ['-C', repoPath, ...args]);
        await realExecFileAsync('git', ['init', repoPath]);
        const urls = [
          'https://user:retained-secret@gitlab.com/owner/mirror.git',
          'https://user:github-secret-one@github.com/owner/one.git',
          'https://user:github-secret-two@github.com/owner/two.git',
        ];
        for (const url of urls) await run('config', '--local', '--add', key, url);
        let writes = 0;
        execSpy.mockImplementation(async (file, args, options) => {
          if ((args.includes('--replace-all') || args.includes('--add')) && ++writes === failAt) {
            throw Object.assign(new Error(`Command failed: git ${args.join(' ')}`), {
              code: 128,
              cmd: args.join(' '),
              stderr: args.join(' '),
            });
          }
          return realExecFileAsync(file, args, options);
        });

        const result = await installCredentialHelper(repoPath);
        expect(result.kind).toBe('failed');
        if (result.kind !== 'failed') throw new Error('expected write failure');
        const diagnostic = result.error.stack + JSON.stringify(result.error);
        // The GitHub tokens' absence is token-hygiene.test.ts's; this is the other forge's.
        expect(diagnostic).not.toContain('retained-secret');
        const destinations = async () => {
          const { stdout } = await run('config', '--local', '--get-all', key);
          const values = stdout.trim().split('\n');
          expect(values).toContain(urls[0]);
          return values.map(value => {
            const url = new URL(value);
            url.username = '';
            url.password = '';
            return url.href;
          });
        };
        const expected = [
          'https://gitlab.com/owner/mirror.git',
          'https://github.com/owner/one.git',
          'https://github.com/owner/two.git',
        ];
        expect(await destinations()).toEqual(expected);
        expect((await installCredentialHelper(repoPath)).kind).toBe('installed');
        expect(await destinations()).toEqual(expected);
        const { stdout } = await run('config', '--local', '--get-all', key);
        expect(stdout).not.toContain('github-secret');
      });
    }
  }

  test.skipIf(process.platform === 'win32' || skipCompiledBinaryTests())(
    'loads from Docker source packaging and embeds in a compiled binary',
    async () => {
      execSpy.mockRestore();
      const buildRoot = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-credhelper-compiled-')));
      const entryPath = join(buildRoot, 'entry.ts');
      const binaryPath = join(buildRoot, 'credential-helper-asset');
      const packagedAuthDir = join(buildRoot, 'app', 'packages', 'core', 'src', 'github-auth');
      await cp(import.meta.dir, packagedAuthDir, { recursive: true });
      const modulePath = join(packagedAuthDir, 'credential-helper-script.ts');
      await writeFile(
        entryPath,
        `import { credentialHelperScript } from ${JSON.stringify(modulePath)};\nprocess.stdout.write(credentialHelperScript);\n`
      );

      await git.execFileAsync('bun', ['build', '--compile', '--outfile', binaryPath, entryPath], {
        timeout: 30_000,
      });
      const { stdout } = await git.execFileAsync(binaryPath, [], { timeout: 5_000 });

      expect(stdout).toContain('Git credential helper for the Archon GitHub App');
      expect(stdout).toContain('/git-credential');
    }
  );

  test.skipIf(process.platform === 'win32')(
    'retry repairs partial local config and supplies a refreshed token to Git',
    async () => {
      execSpy.mockRestore();
      archonHome = join(archonHome, "with space and 'quote");
      process.env.ARCHON_HOME = archonHome;
      const repoPath = join(archonHome, 'repo');
      const fakeBin = join(archonHome, 'fake-bin');
      await mkdir(fakeBin, { recursive: true });
      await writeFile(
        join(fakeBin, 'curl'),
        '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CURL_ARGS"\ncat > "$CURL_BODY"\nprintf \'%s\\n\' \'{"token":"fresh-installation-token"}\'\n',
        { mode: 0o755 }
      );
      await git.execFileAsync('git', ['init', repoPath], { timeout: 5_000 });

      const helperPath = join(archonHome, 'bin', 'git-credential-archon');
      await mkdir(join(archonHome, 'bin'));
      await writeFile(helperPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await git.execFileAsync('git', [
        '-C',
        repoPath,
        'config',
        'credential.https://github.com.helper',
        `!'${helperPath.replaceAll("'", "'\"'\"'")}'`,
      ]);
      const missingPathConfig = await runHelper(
        [
          'git',
          '-C',
          repoPath,
          'config',
          '--local',
          '--get',
          'credential.https://github.com.useHttpPath',
        ],
        '',
        { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
      );
      expect(missingPathConfig.exitCode).toBe(1);

      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await installCredentialHelper(repoPath)).kind).toBe('installed');
        const { exitCode, stdout, stderr } = await runHelper(
          ['git', '-C', repoPath, 'credential', 'fill'],
          'protocol=https\nhost=github.com\npath=owner/repo.git\n\n',
          {
            ...process.env,
            [GIT_CREDENTIAL_PORT_ENV]: '43210',
            PORT: '3000',
            CURL_ARGS: join(archonHome, 'curl-args'),
            CURL_BODY: join(archonHome, 'curl-body'),
            ARCHON_GIT_CREDENTIAL: CREDENTIAL,
            PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
          }
        );
        expect(exitCode, stderr).toBe(0);
        const credentials = git.githubTokenCredentials('fresh-installation-token');
        expect(stdout).toContain(`username=${credentials.username}\n`);
        expect(stdout).toContain(`password=${credentials.password}\n`);
        expect(stderr).toBe('');
        const curlArgs = await readFile(join(archonHome, 'curl-args'), 'utf8');
        expect(curlArgs).toContain('http://127.0.0.1:43210/git-credential');
        // The credential travels in the request body on stdin, never in curl's arguments.
        expect(curlArgs).not.toContain(CREDENTIAL);
        expect(JSON.parse(await readFile(join(archonHome, 'curl-body'), 'utf8'))).toEqual({
          protocol: 'https',
          host: 'github.com',
          path: 'owner/repo.git',
          credential: CREDENTIAL,
        });
      }
      const { stdout: config } = await git.execFileAsync('git', [
        '-C',
        repoPath,
        'config',
        '--local',
        '--list',
      ]);
      expect(config).toContain('credential.https://github.com.usehttppath=true');
      expect(config).not.toContain('fresh-installation-token');
    }
  );
  test.skipIf(process.platform === 'win32')(
    'installed helper reaches a real loopback server',
    async () => {
      execSpy.mockRestore();
      const repoPath = join(archonHome, 'repo');
      await git.execFileAsync('git', ['init', repoPath], { timeout: 5_000 });
      expect((await installCredentialHelper(repoPath)).kind).toBe('installed');
      const requests: { host: string; path: string; body: unknown }[] = [];
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          const url = new URL(request.url);
          requests.push({ host: url.hostname, path: url.pathname, body: await request.json() });
          return Response.json({ token: 'loopback-test-token' });
        },
      });
      try {
        expect(server.port).not.toBe(3090);
        const { exitCode, stdout, stderr } = await runHelper(
          ['git', '-C', repoPath, 'credential', 'fill'],
          'protocol=https\nhost=github.com\npath=owner/repo\n\n',
          {
            ...process.env,
            [GIT_CREDENTIAL_PORT_ENV]: String(server.port),
            ARCHON_GIT_CREDENTIAL: CREDENTIAL,
            PORT: '3000',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
          }
        );
        expect(exitCode, stderr).toBe(0);
        expect(stdout).toContain('password=loopback-test-token');
        expect(stderr).toBe('');
        expect(requests).toEqual([
          {
            host: '127.0.0.1',
            path: '/git-credential',
            body: {
              protocol: 'https',
              host: 'github.com',
              path: 'owner/repo',
              credential: CREDENTIAL,
            },
          },
        ]);

        // A process without a credential, such as an operator's shell, is not answered.
        const { ARCHON_GIT_CREDENTIAL: _dropped, ...withoutCredential } = process.env;
        const shell = await runHelper(
          ['git', '-C', repoPath, 'credential', 'fill'],
          'protocol=https\nhost=github.com\npath=owner/repo\n\n',
          {
            ...withoutCredential,
            [GIT_CREDENTIAL_PORT_ENV]: String(server.port),
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
          }
        );
        expect(shell.stdout).not.toContain('loopback-test-token');
        expect(shell.stderr).toContain('no Archon git credential');
        expect(requests).toHaveLength(1);
      } finally {
        server.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32').each(['http_proxy', 'ALL_PROXY'])(
    'a proxy in %s never sees the loopback request',
    async variable => {
      const helperPath = await installCredentialHelperScript();
      const source = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => Response.json({ token: 'loopback-test-token' }),
      });
      const proxied: string[] = [];
      const proxy = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
          proxied.push(request.url);
          return new Response('proxy');
        },
      });
      try {
        // Not spread from process.env: an inherited no_proxy or ~/.curlrc would decide the result.
        const { stdout } = await runHelper(
          [helperPath, 'get'],
          'protocol=https\nhost=github.com\npath=owner/repo\n\n',
          {
            PATH: process.env.PATH,
            HOME: archonHome,
            [GIT_CREDENTIAL_PORT_ENV]: String(source.port),
            ARCHON_GIT_CREDENTIAL: CREDENTIAL,
            [variable]: `http://127.0.0.1:${String(proxy.port)}`,
          }
        );
        expect(proxied).toEqual([]);
        expect(stdout).toContain('password=loopback-test-token');
      } finally {
        source.stop(true);
        proxy.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    'with GITHUB_URL set, the helper answers for that Enterprise host and git never asks it about github.com',
    async () => {
      execSpy.mockRestore();
      const repoPath = join(archonHome, 'repo');
      await git.execFileAsync('git', ['init', repoPath], { timeout: 5_000 });
      await git.execFileAsync('git', [
        '-C',
        repoPath,
        'remote',
        'add',
        'origin',
        'https://user:stale-secret@github.example.com:8443/owner/repo.git',
      ]);
      const previous = process.env.GITHUB_URL;
      process.env.GITHUB_URL = 'https://GitHub.example.com:8443';
      try {
        expect((await installCredentialHelper(repoPath)).kind).toBe('installed');
      } finally {
        if (previous === undefined) delete process.env.GITHUB_URL;
        else process.env.GITHUB_URL = previous;
      }
      const requests: unknown[] = [];
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(request) {
          requests.push(await request.json());
          return Response.json({ token: 'enterprise-test-token' });
        },
      });
      const env = {
        ...process.env,
        [GIT_CREDENTIAL_PORT_ENV]: String(server.port),
        ARCHON_GIT_CREDENTIAL: CREDENTIAL,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
      };
      try {
        const enterprise = await runHelper(
          ['git', '-C', repoPath, 'credential', 'fill'],
          'protocol=https\nhost=github.example.com:8443\npath=owner/repo\n\n',
          env
        );
        expect(enterprise.exitCode, enterprise.stderr).toBe(0);
        expect(enterprise.stdout).toContain('password=enterprise-test-token');
        const dotcom = await runHelper(
          ['git', '-C', repoPath, 'credential', 'fill'],
          'protocol=https\nhost=github.com\npath=owner/repo\n\n',
          env
        );
        expect(dotcom.stdout).not.toContain('enterprise-test-token');
        expect(requests).toEqual([
          {
            protocol: 'https',
            host: 'github.example.com:8443',
            path: 'owner/repo',
            credential: CREDENTIAL,
          },
        ]);
        const { stdout: remote } = await git.execFileAsync('git', [
          '-C',
          repoPath,
          'config',
          '--get',
          'remote.origin.url',
        ]);
        expect(remote.trim()).toBe('https://github.example.com:8443/owner/repo.git');
      } finally {
        server.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    'replaces a PAT embedded in a GitHub remote URL with the installed helper',
    async () => {
      execSpy.mockRestore();
      const repoPath = join(archonHome, 'repo');
      const pat = 'stale-pat-token';
      const run = (...args: string[]) =>
        git.execFileAsync('git', ['-C', repoPath, ...args], { timeout: 5_000 });
      await git.execFileAsync('git', ['init', repoPath], { timeout: 5_000 });
      await run(
        'remote',
        'add',
        'origin',
        `https://x-access-token:${pat}@github.com/owner/repo.git`
      );
      await run(
        'remote',
        'set-url',
        '--push',
        'origin',
        `https://${pat}@github.com/owner/repo.git`
      );
      await run('remote', 'add', 'mirror', 'https://user:other-forge@gitlab.com/owner/repo.git');
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => Response.json({ token: 'loopback-test-token' }),
      });
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          expect((await installCredentialHelper(repoPath)).kind).toBe('installed');
          const { stdout: remotes } = await run('remote', '-v');
          expect(remotes).toBe(
            'mirror\thttps://user:other-forge@gitlab.com/owner/repo.git (fetch)\n' +
              'mirror\thttps://user:other-forge@gitlab.com/owner/repo.git (push)\n' +
              'origin\thttps://github.com/owner/repo.git (fetch)\n' +
              'origin\thttps://github.com/owner/repo.git (push)\n'
          );
          const { stdout: config } = await run('config', '--local', '--list');
          expect(config).not.toContain(pat);
          // Git builds the credential request from the remote URL it fetches from.
          const { stdout: pushUrl } = await run('remote', 'get-url', '--push', 'origin');
          const { exitCode, stdout, stderr } = await runHelper(
            ['git', '-C', repoPath, 'credential', 'fill'],
            `url=${pushUrl.trim()}\n\n`,
            {
              ...process.env,
              [GIT_CREDENTIAL_PORT_ENV]: String(server.port),
              ARCHON_GIT_CREDENTIAL: CREDENTIAL,
              GIT_CONFIG_GLOBAL: '/dev/null',
              GIT_CONFIG_SYSTEM: '/dev/null',
              GIT_TERMINAL_PROMPT: '0',
            }
          );
          expect(exitCode, stderr).toBe(0);
          expect(stdout).toContain('password=loopback-test-token\n');
          expect(stdout).not.toContain(pat);
        }
      } finally {
        server.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    "a run's git stops at Archon's helper when it gets no token, asking no askpass or other helper",
    async () => {
      const result = await installCredentialHelper('/tmp/some-worktree');
      if (result.kind !== 'installed') throw result.error;
      // A GitHub host that asks for credentials, and an Archon port nothing listens on.
      const github = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () =>
          new Response('auth', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="p"' } }),
      });
      const dead = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
      const deadPort = String(dead.port);
      dead.stop(true);
      try {
        const home = join(archonHome, 'home');
        await mkdir(home);
        const askpassMarker = join(home, 'askpass-called');
        const helperMarker = join(home, 'helper-called');
        const askpass = join(home, 'askpass');
        await writeFile(askpass, `#!/bin/sh\ntouch '${askpassMarker}'\necho operator-secret\n`, {
          mode: 0o755,
        });
        await writeFile(
          join(home, '.gitconfig'),
          `[credential]\n\thelper = "!f() { touch '${helperMarker}'; echo username=operator; echo password=operator-secret; }; f"\n`
        );
        const host: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_ASKPASS: askpass,
          GITHUB_URL: `http://127.0.0.1:${github.port}`,
          [GIT_CREDENTIAL_PORT_ENV]: deadPort,
          ARCHON_GIT_CREDENTIAL: CREDENTIAL,
        };
        const env = {
          ...host,
          ...archonCredentialHelperEnv(result.helperPath, host),
        };
        const child = Bun.spawn(
          ['git', 'ls-remote', `http://127.0.0.1:${github.port}/acme/api.git`],
          { env, stdout: 'pipe', stderr: 'pipe' }
        );
        const [exitCode, stderr] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        expect(exitCode).not.toBe(0);
        expect(stderr).toContain('git-credential-archon: curl to');
        expect(await Bun.file(askpassMarker).exists()).toBe(false);
        expect(await Bun.file(helperMarker).exists()).toBe(false);

        // Archon's helper as a checkout's own config registers it, plain, falls through to the
        // next credential even with an Archon credential in the env: only the chain stops.
        const helperKey = `credential.http://127.0.0.1:${github.port}.helper`;
        const operator = Bun.spawn(
          [
            'git',
            '-c',
            `${helperKey}=`,
            '-c',
            `${helperKey}=${credentialHelperCommand(result.helperPath, 'fall-through')}`,
            'ls-remote',
            `http://127.0.0.1:${github.port}/acme/api.git`,
          ],
          { env: host, stdout: 'pipe', stderr: 'pipe' }
        );
        await operator.exited;
        expect(await Bun.file(askpassMarker).exists()).toBe(true);
      } finally {
        github.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    "a repository outside the run's token reach stops git with the tokenRepositories remedy",
    async () => {
      const result = await installCredentialHelper('/tmp/some-worktree');
      if (result.kind !== 'installed') throw result.error;
      const github = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: () =>
          new Response('auth', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="p"' } }),
      });
      const githubUrl = `http://127.0.0.1:${github.port}`;
      const host = parseGitHubHost(githubUrl);
      if (!host) throw new Error('bad fixture host');
      const run = newGitCredential('0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b');
      // The real handler, for a running folder run whose reach does not cover the repository.
      const source = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: createGitCredentialHandler({
          getProjectToken: async (_project, requested) => {
            throw new OutsideTokenReachError(
              '_folder/services',
              `${requested.owner}/${requested.repo}`
            );
          },
          github: host,
          readRun: async () => ({
            status: 'running',
            metadata: { git_credential_sha256: hashGitCredentialSecret(run.secret) },
            project: { kind: 'folder', slug: 'services' },
          }),
          readTurn: async () => null,
          engineCredentialHash: hashGitCredentialSecret('a'.repeat(64)),
        }),
      });
      try {
        const home = join(archonHome, 'home');
        await mkdir(home);
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GITHUB_URL: githubUrl,
          [GIT_CREDENTIAL_PORT_ENV]: String(source.port),
          ARCHON_GIT_CREDENTIAL: formatGitCredential(run),
        };
        const child = Bun.spawn(['git', 'ls-remote', `${githubUrl}/acme/api.git`], {
          env: { ...env, ...archonCredentialHelperEnv(result.helperPath, env) },
          stdout: 'pipe',
          stderr: 'pipe',
        });
        const [exitCode, stderr] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        expect(exitCode).not.toBe(0);
        expect(stderr).toContain(
          'git-credential-archon: acme/api is outside the token reach of _folder/services; ' +
            'list it under githubApp.tokenRepositories for _folder/services in ~/.archon/config.yaml'
        );
      } finally {
        source.stop(true);
        github.stop(true);
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    'rejects invalid input before invoking curl',
    async () => {
      const result = await installCredentialHelper('/tmp/some-worktree');
      if (result.kind !== 'installed') throw result.error;
      const fakeBin = join(archonHome, 'fake-bin');
      const argsPath = join(archonHome, 'curl-args');
      await mkdir(fakeBin);
      await writeFile(
        join(fakeBin, 'curl'),
        '#!/bin/sh\nprintf called > "$CURL_ARGS"\nprintf \'%s\\n\' \'{"token":"test-token"}\'\n',
        { mode: 0o755 }
      );
      const env = {
        ...process.env,
        [GIT_CREDENTIAL_PORT_ENV]: '43210',
        ARCHON_GIT_CREDENTIAL: CREDENTIAL,
        PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        CURL_ARGS: argsPath,
      };
      const invalidInputs = [
        // The server decides which host gets a token; the script refuses only what
        // cannot be forwarded safely.
        { protocol: 'ssh', host: 'github.com', path: 'owner/repo', port: '43210' },
        ...['', 'github.com","x', 'github.com/evil', 'github.com secret'].map(host => ({
          protocol: 'https',
          host,
          path: 'owner/repo',
          port: '43210',
        })),
        ...['', 'repo', 'owner/repo\\u002e', 'owner/repo\",\"path\":\"victim\\u002fproject'].map(
          path => ({ protocol: 'https', host: 'github.com', path, port: '43210' })
        ),
        ...['', '0', '65536', '123456', '3000/secret', 'secret-token'].map(port => ({
          protocol: 'https',
          host: 'github.com',
          path: 'owner/repo',
          port,
        })),
      ];
      // Called by the engine's chain (`--stop-on-failure`), the helper stops git (`quit=1`)
      // instead of letting it ask a later helper, askpass or the terminal, whatever the env
      // holds. Called plainly, as a checkout's config registers it, it lets git go on.
      const failing = 'protocol=ssh\nhost=github.com\npath=owner/repo\n\n';
      const { ARCHON_GIT_CREDENTIAL: _credential, ...unset } = env;
      for (const credentialEnv of [env, { ...env, ARCHON_GIT_CREDENTIAL: '' }, unset])
        expect(
          (await runHelper([result.helperPath, '--stop-on-failure', 'get'], failing, credentialEnv))
            .stdout
        ).toBe('quit=1\n');
      const plain = await runHelper([result.helperPath, 'get'], failing, env);
      expect(plain.stdout).toBe('');
      expect(plain.stderr).toContain('git-credential-archon:');
      // A credential that could break out of the JSON body is not forwarded.
      const forged = await runHelper(
        [result.helperPath, '--stop-on-failure', 'get'],
        'protocol=https\nhost=github.com\npath=owner/repo\n\n',
        { ...env, ARCHON_GIT_CREDENTIAL: 'engine.x","path":"victim/repo' }
      );
      expect(forged.stdout).toBe('quit=1\n');
      expect(forged.stderr).toContain('malformed Archon git credential');
      expect(await Bun.file(argsPath).exists()).toBe(false);
      for (const { protocol, host, path, port } of invalidInputs) {
        const { exitCode, stdout, stderr } = await runHelper(
          [result.helperPath, '--stop-on-failure', 'get'],
          `protocol=${protocol}\nhost=${host}\npath=${path}\n\n`,
          { ...env, [GIT_CREDENTIAL_PORT_ENV]: port }
        );
        expect(exitCode).toBe(0);
        expect(stdout).toBe('quit=1\n');
        expect(stderr).toContain('git-credential-archon:');
        expect(stderr).not.toContain('secret');
        expect(await Bun.file(argsPath).exists()).toBe(false);
      }
      for (const action of ['store', 'erase']) {
        const { stdout, stderr } = await runHelper([result.helperPath, action], '', env);
        expect(stdout).toBe('');
        expect(stderr).toBe('');
        expect(await Bun.file(argsPath).exists()).toBe(false);
      }
      for (const path of ['owner/repo', 'owner/repo.git', 'own-er/re.po.git']) {
        const { stdout, stderr } = await runHelper(
          [result.helperPath, 'get'],
          `protocol=https\nhost=github.com\npath=${path}\n\n`,
          env
        );
        expect(stdout).toContain('password=test-token');
        expect(stderr).toBe('');
      }
      expect(await readFile(argsPath, 'utf8')).toBe('called');
    }
  );

  test.skipIf(process.platform === 'win32')(
    'transport failure does not expose curl stderr',
    async () => {
      const result = await installCredentialHelper('/tmp/some-worktree');
      if (result.kind !== 'installed') throw result.error;
      const fakeBin = join(archonHome, 'fake-bin');
      await mkdir(fakeBin);
      await writeFile(join(fakeBin, 'curl'), '#!/bin/sh\nprintf secret-token >&2\nexit 22\n', {
        mode: 0o755,
      });
      const { exitCode, stdout, stderr } = await runHelper(
        [result.helperPath, '--stop-on-failure', 'get'],
        'protocol=https\nhost=github.com\npath=owner/repo\n\n',
        {
          ...process.env,
          [GIT_CREDENTIAL_PORT_ENV]: '43210',
          ARCHON_GIT_CREDENTIAL: CREDENTIAL,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
        }
      );
      expect(exitCode).toBe(0);
      expect(stdout).toBe('quit=1\n');
      expect(stderr).toContain('exit 22');
      expect(stderr).not.toContain('secret-token');
    }
  );
});
