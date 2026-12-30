import {
  GIT_CREDENTIAL_PORT_ENV,
  RUN_GITHUB_IDENTITY_HANDOFF_ENV,
} from '@archon/paths/github-token-env';
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import {
  archonCredentialHelperPath,
  credentialHelperCommand,
  engineGitEnv,
} from './credential-helper-env';
import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { gitDeadline } from './git-deadline';

const trackTempRoot = trackTempRoots();

describe("Archon's own git in a process hosting the credential source", () => {
  /** A host whose global config has a helper that records every `store`, as the keychain does. */
  function host(): { env: NodeJS.ProcessEnv; stored: string } {
    const home = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-engine-git-home-')));
    const stored = join(home, 'stored');
    // Forward slashes: a backslash in a quoted git config value is an escape.
    writeFileSync(
      join(home, '.gitconfig'),
      `[credential]\n\thelper = "!f() { test \\"$1\\" = store && cat > '${stored.replaceAll('\\', '/')}'; exit 0; }; f"\n`
    );
    // The test's own environment, so git starts on Windows (it needs SystemRoot and the
    // like), without any git config the runner passes through the environment.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))
    );
    const env: NodeJS.ProcessEnv = {
      ...inherited,
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GITHUB_URL: '',
      ARCHON_GIT_CREDENTIAL: 'engine.placeholder',
      [GIT_CREDENTIAL_PORT_ENV]: '3090',
    };
    return { env, stored };
  }

  /** A checkout, with Archon's helper registered for the GitHub host as a managed clone has. */
  function checkout(env: NodeJS.ProcessEnv, managed: boolean): string {
    const repo = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-engine-git-repo-')));
    spawnSync('git', ['init', '-q', repo], { env });
    if (managed) {
      const helper = credentialHelperCommand(archonCredentialHelperPath(), 'fall-through');
      spawnSync('git', ['-C', repo, 'config', 'credential.https://github.com.helper', helper], {
        env,
      });
    }
    return repo;
  }

  // What git does after a fetch or push that authenticated: offer the credential to every helper.
  const approve = (env: NodeJS.ProcessEnv, cwd: string): void => {
    spawnSync('git', ['credential', 'approve'], {
      cwd,
      env,
      input:
        'protocol=https\nhost=github.com\npath=acme/api.git\nusername=x-access-token\npassword=ghs_engine\n\n',
    });
  };

  test("a remote command in a managed clone asks Archon's helper only, so nothing stores the token", async () => {
    const { env, stored } = host();
    const repo = checkout(env, true);
    approve(env, repo);
    expect(existsSync(stored)).toBe(true); // without the reset, the host helper stores it

    const fetchEnv = await engineGitEnv(['fetch', 'origin'], {
      cwd: repo,
      env,
      deadline: gitDeadline(),
    });
    expect(fetchEnv.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
    // The chain registers Archon's helper to stop git when it cannot answer.
    expect(fetchEnv.GIT_CONFIG_PARAMETERS).toContain(
      "git-credential-archon'\\'' --stop-on-failure'"
    );
    const pushEnv = await engineGitEnv(['-C', repo, 'push', 'origin', 'main'], {
      env,
      deadline: gitDeadline(),
    });
    expect(pushEnv.GIT_CONFIG_PARAMETERS).toBe(fetchEnv.GIT_CONFIG_PARAMETERS);

    rmSync(stored);
    approve(fetchEnv, repo);
    expect(existsSync(stored)).toBe(false);
  });

  test("a checkout without Archon's helper keeps the operator's own credentials until Archon registers it", async () => {
    const { env } = host();
    const repo = checkout(env, false);
    expect(
      await engineGitEnv(['fetch', 'origin'], { cwd: repo, env, deadline: gitDeadline() })
    ).toBe(env);

    // Another process registers the helper; nothing in this one is told.
    const helper = credentialHelperCommand(archonCredentialHelperPath(), 'fall-through');
    spawnSync('git', ['-C', repo, 'config', 'credential.https://github.com.helper', helper], {
      env,
    });
    const after = await engineGitEnv(['fetch', 'origin'], {
      cwd: repo,
      env,
      deadline: gitDeadline(),
    });
    expect(after.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
  });

  test('any command in a managed clone gets the reset; git outside App mode keeps its env', async () => {
    const { env } = host();
    const repo = checkout(env, true);
    const status = await engineGitEnv(['status'], { cwd: repo, env, deadline: gitDeadline() });
    expect(status.GIT_CONFIG_PARAMETERS).toStartWith("'credential.https://github.com.helper='");
    const submodule = await engineGitEnv(['-c', 'x.y=z', 'submodule', 'update'], {
      cwd: repo,
      env,
      deadline: gitDeadline(),
    });
    expect(submodule.GIT_CONFIG_PARAMETERS).toBe(status.GIT_CONFIG_PARAMETERS);
    const pat = { ...env, ARCHON_GIT_CREDENTIAL: undefined };
    expect(
      await engineGitEnv(['fetch', 'origin'], { cwd: repo, env: pat, deadline: gitDeadline() })
    ).toBe(pat);
  });

  test("git that carries a run's GitHub identity keeps it; the engine's App helper never replaces it", async () => {
    const { env } = host();
    const repo = checkout(env, true);
    // A run-as user's scrub or connected helper, read as the run (`remoteReadIdentity`) or in a
    // `trigger execute` child the identity was handed to.
    for (const marker of [{ [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1' }, { WORKFLOW_ID: 'run-1' }]) {
      const identity = {
        ...env,
        ...marker,
        GH_TOKEN: '',
        GIT_CONFIG_PARAMETERS: "'credential.helper='",
      };
      expect(
        await engineGitEnv(['fetch', 'origin'], {
          cwd: repo,
          env: identity,
          deadline: gitDeadline(),
        })
      ).toBe(identity);
    }
  });

  // The stub is a shell script, which execFile runs only where it can exec a `#!` file.
  test.skipIf(process.platform === 'win32')(
    "a stalled helper probe ends within the caller's bound, naming the command and the checkout",
    async () => {
      const { env } = host();
      const repo = checkout(env, true);
      const realGit = Bun.which('git');
      if (!realGit) throw new Error('git is not on PATH');
      const bin = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-stalling-git-')));
      // `exec` makes the sleep the process the timeout kills: a forked sleep would keep the
      // stdout pipe open, and execFile would wait on it after the kill.
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase " $* " in *" config --get-all "*) exec sleep 30;; esac\nexec '${realGit}' "$@"\n`
      );
      chmodSync(join(bin, 'git'), 0o755);
      const stalling = { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ''}` };

      const started = performance.now();
      // What forge access runs at run start, from several runs at once.
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () =>
          execFileAsync('git', ['-C', repo, 'remote'], { env: stalling, timeout: 300 })
        )
      );
      expect(performance.now() - started).toBeLessThan(3_000);
      for (const result of results) {
        expect(result.status).toBe('rejected');
        const failure = (result as PromiseRejectedResult).reason;
        expect(failure).toBeInstanceOf(GitFailure);
        expect((failure as GitFailure).kind).toBe('timeout');
        expect((failure as GitFailure).message).toContain(`-C ${repo} config --get-all`);
        expect((failure as GitFailure).message).toContain('timed out after 300 ms');
        for (const evidence of [failure.message, failure.stderr, failure.stdout])
          expect(String(evidence)).not.toContain('engine.placeholder');
      }
    }
  );

  test.skipIf(process.platform === 'win32')(
    'the helper probe and the command share one bound, so a slow probe leaves the command less',
    async () => {
      const { env } = host();
      const repo = checkout(env, true);
      const realGit = Bun.which('git');
      if (!realGit) throw new Error('git is not on PATH');
      const bin = trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-slow-probe-git-')));
      // The probe answers after 500 ms; the command itself stalls.
      writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase " $* " in *" config --get-all "*) sleep 0.5; exec '${realGit}' "$@";; *" status "*) exec sleep 30;; esac\nexec '${realGit}' "$@"\n`
      );
      chmodSync(join(bin, 'git'), 0o755);
      const slow = { ...env, PATH: `${bin}${delimiter}${env.PATH ?? ''}` };

      const started = performance.now();
      const failure = await execFileAsync('git', ['-C', repo, 'status'], {
        env: slow,
        timeout: 1_000,
      }).catch((error: unknown) => error);
      // Separate budgets would run 500 ms of probe, then 1000 ms of command.
      expect(performance.now() - started).toBeLessThan(1_350);
      expect(failure).toBeInstanceOf(GitFailure);
      expect((failure as GitFailure).kind).toBe('timeout');
      expect((failure as GitFailure).message).toContain(`-C ${repo} status`);
      expect((failure as GitFailure).message).toContain('timed out after 1000 ms');
    }
  );

  test('a vanished checkout keeps its env, so the command reports no repository', async () => {
    const { env } = host();
    const missing = join(trackTempRoot(mkdtempSync(join(tmpdir(), 'archon-gone-'))), 'gone');
    expect(await engineGitEnv(['-C', missing, 'status'], { env, deadline: gitDeadline() })).toBe(
      env
    );
    const failure = await execFileAsync('git', ['-C', missing, 'status'], { env }).catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(GitFailure);
    expect((failure as GitFailure).kind).toBe('not_repository');
  });
});
