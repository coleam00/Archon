import { trackTempRoots } from '@archon/paths/test-utils';
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import {
  chmod,
  mkdtemp,
  readFile,
  mkdir as realMkdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { saveEnvironment } from './test-fixtures/environment';
import { clearLogger, git, mockLogger, output, repo } from './test-fixtures/git-harness';

const trackTempRoot = trackTempRoots();

describe('git utilities', () => {
  beforeEach(clearLogger);
  describe('addSafeDirectory', () => {
    let execSpy: Mock<typeof git.execFileAsync>;

    beforeEach(() => {
      execSpy = spyOn(git, 'execFileAsync');
    });

    afterEach(() => {
      execSpy.mockRestore();
    });

    test('times out a hung initial config read before any write', async () => {
      execSpy.mockRestore();
      const realExec = git.execFileAsync;
      let killed = false;
      // The product's 10 s limit is asserted, then a short one stands in for it, so the
      // kill still comes from the real exec without waiting out 10 s.
      execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (_file, args, options) => {
        // The ownership probe refuses, so the grant goes on to read the config.
        if (!args.includes('config')) throw new Error('dubious ownership');
        expect(args).toContain('--get-all');
        expect(options?.timeout).toBe(10000);
        try {
          return await realExec(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], {
            ...options,
            timeout: 200,
          });
        } catch (error) {
          killed = error instanceof Error && 'killed' in error && error.killed === true;
          throw error;
        }
      });
      await expect(git.addSafeDirectory(repo('/workspace/repo'))).rejects.toThrow(
        'Failed to add safe directory'
      );
      expect(killed).toBe(true);
      expect(execSpy.mock.calls.filter(([, args]) => args.includes('config'))).toHaveLength(1);
    }, 15000);

    test.each([false, true])(
      'reset repair preserves accepted trust (write fails: %s)',
      async fail => {
        execSpy.mockRestore();
        const realExec = git.execFileAsync;
        const root = trackTempRoot(
          (await mkdtemp(join(tmpdir(), 'git-safe-atomic-'))).replaceAll('\\', '/')
        );
        const config = join(root, 'gitconfig');
        const restoreEnvironment = saveEnvironment(
          'GIT_CONFIG_GLOBAL',
          'GIT_TEST_ASSUME_DIFFERENT_OWNER'
        );
        // Git refuses the repository on ownership, so the grant is needed.
        Object.assign(process.env, {
          GIT_CONFIG_GLOBAL: config,
          GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        });
        try {
          await realExec('git', ['init', root]);
          await writeFile(config, `[safe]\n directory = ${JSON.stringify(root)}\n directory = \n`);
          if (process.platform !== 'win32') await chmod(config, 0o660);
          const configMode = (await stat(config)).mode;
          const checkTrust = async (): Promise<void> => {
            await realExec('git', ['-C', root, 'status', '--porcelain'], {
              env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' },
            });
          };
          let checkedIntermediate = false;
          execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (file, args, options) => {
            if (args?.includes('--get-all')) {
              const snapshot = await realExec(file, args, options);
              // Another setup completes after this reader took its snapshot.
              await realExec('git', [
                'config',
                '--global',
                '--fixed-value',
                '--unset-all',
                'safe.directory',
                root,
              ]);
              await realExec('git', [
                'config',
                '--global',
                '--fixed-value',
                '--replace-all',
                'safe.directory',
                root,
                root,
              ]);
              await realExec('git', ['config', '--global', 'test.concurrent', 'retained']);
              await checkTrust();
              return snapshot;
            }
            if (args?.includes('--unset-all')) {
              const result = await realExec(file, args, options);
              await checkTrust();
              checkedIntermediate = true;
              return result;
            }
            if (fail && args?.includes('--replace-all'))
              throw new Error('injected replacement failure');
            return realExec(file, args, options);
          });
          if (fail)
            await expect(git.addSafeDirectory(repo(root))).rejects.toThrow(
              'injected replacement failure'
            );
          else await git.addSafeDirectory(repo(root));
          expect(checkedIntermediate).toBe(true);
          await checkTrust();
          expect(
            (await realExec('git', ['config', '--global', '--null', '--get-all', 'safe.directory']))
              .stdout
          ).toBe(`\0${root}\0`);
          expect(
            (await realExec('git', ['config', '--global', 'test.concurrent'])).stdout.trim()
          ).toBe('retained');
          expect(await Bun.file(`${config}.lock`).exists()).toBe(false);
          expect((await stat(config)).mode).toBe(configMode);
        } finally {
          execSpy.mockRestore();
          restoreEnvironment();
        }
      }
    );

    test('preserves the config failure when lock cleanup also fails', async () => {
      execSpy.mockRestore();
      const realExec = git.execFileAsync;
      const root = trackTempRoot(
        await realpath(await mkdtemp(join(tmpdir(), 'git-safe-cleanup-')))
      );
      const config = join(root, 'gitconfig');
      const restoreEnvironment = saveEnvironment(
        'GIT_CONFIG_GLOBAL',
        'GIT_TEST_ASSUME_DIFFERENT_OWNER'
      );
      Object.assign(process.env, {
        GIT_CONFIG_GLOBAL: config,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      });
      try {
        await writeFile(config, '[safe]\n\tdirectory = /workspace/repo\n\tdirectory = \n');
        execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (file, args, options) => {
          if (args?.includes('--unset-all')) {
            await rm(`${config}.lock`);
            throw new Error('injected configuration failure');
          }
          return realExec(file, args, options);
        });

        await expect(git.addSafeDirectory(repo('/workspace/repo'))).rejects.toThrow(
          'injected configuration failure'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { err: expect.objectContaining({ code: 'ENOENT' }), lockPath: `${config}.lock` },
          'safe_directory_lock_cleanup_failed'
        );
        expect(await readFile(config, 'utf8')).toBe(
          '[safe]\n\tdirectory = /workspace/repo\n\tdirectory = \n'
        );
      } finally {
        execSpy.mockRestore();
        restoreEnvironment();
      }
    });

    test.each(['include-reset', 'two-globals'])(
      'repairs effective global trust across %s',
      async layout => {
        execSpy.mockRestore();
        const root = trackTempRoot(
          (await realpath(await mkdtemp(join(tmpdir(), 'git-safe-sources-')))).replaceAll('\\', '/')
        );
        const restoreEnvironment = saveEnvironment(
          'HOME',
          'XDG_CONFIG_HOME',
          'GIT_CONFIG_GLOBAL',
          'GIT_TEST_ASSUME_DIFFERENT_OWNER'
        );
        Object.assign(process.env, {
          HOME: root,
          XDG_CONFIG_HOME: join(root, 'xdg'),
          GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        });
        delete process.env.GIT_CONFIG_GLOBAL;
        try {
          await realMkdir(join(root, 'xdg/git'), { recursive: true });
          await git.execFileAsync('git', ['init', root]);
          const grant = `[safe]\n directory = "${root}"\n`;
          await writeFile(
            join(root, 'xdg/git/config'),
            `${grant}[safe]\n directory = /workspace/other\n`
          );
          await writeFile(
            join(root, '.gitconfig'),
            layout === 'two-globals' ? grant : `${grant}[include]\n path = reset\n`
          );
          await writeFile(join(root, 'reset'), `${grant}[safe]\n directory = \n`);
          for (let attempt = 0; attempt < 2; attempt++) {
            await git.addSafeDirectory(repo(root));
            const { stdout } = await git.execFileAsync('git', [
              'config',
              '--includes',
              '--null',
              '--get-all',
              'safe.directory',
            ]);
            expect(stdout.split('\0').filter(value => value === root)).toHaveLength(1);
            expect(stdout.split('\0').filter(value => value === '/workspace/other')).toEqual([
              '/workspace/other',
            ]);
            await git.execFileAsync('git', ['-C', root, 'status', '--porcelain'], {
              env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' },
            });
          }
        } finally {
          restoreEnvironment();
        }
      }
    );

    test('repeated setup keeps one exact safe-directory entry and preserves other paths', async () => {
      execSpy.mockRestore();
      const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'git-safe-directory-')));
      const configPath = join(root, 'gitconfig');
      const restoreEnvironment = saveEnvironment(
        'GIT_CONFIG_GLOBAL',
        'GIT_TEST_ASSUME_DIFFERENT_OWNER'
      );
      Object.assign(process.env, {
        GIT_CONFIG_GLOBAL: configPath,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      });
      try {
        await writeFile(configPath, '[safe]\n\tdirectory = /workspace/other\n');
        const repoPath = repo('/workspace/repo.[1] with spaces');
        expect(await git.addSafeDirectory(repoPath)).toBe(true);
        expect(await git.addSafeDirectory(repoPath)).toBe(false);
        const { stdout } = await git.execFileAsync('git', [
          'config',
          '--global',
          '--get-all',
          'safe.directory',
        ]);
        expect(stdout.trim().split('\n')).toEqual(['/workspace/other', repoPath]);
      } finally {
        restoreEnvironment();
      }
    });

    test('a list too large to print at once neither fails a grant nor loses entries on removal', async () => {
      execSpy.mockRestore();
      const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'git-safe-large-'))));
      const configPath = join(root, 'gitconfig');
      const restoreEnvironment = saveEnvironment(
        'GIT_CONFIG_GLOBAL',
        'GIT_TEST_ASSUME_DIFFERENT_OWNER'
      );
      Object.assign(process.env, {
        GIT_CONFIG_GLOBAL: configPath,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
      });
      try {
        const checkout = repo(join(root, 'worktree'));
        // Printed with their origin, these entries pass the 1 MiB an unbounded read can hold.
        const stale = Array.from({ length: 2000 }, (_, i) =>
          join(root, 'workspaces', 'stale'.repeat(110), `task-${i}`)
        );
        const others = [...stale, `${checkout}-other`];
        // Quoted, so a Windows path's backslashes stay literal.
        const lines = others.map(path => `\tdirectory = ${JSON.stringify(path)}`);
        await writeFile(configPath, `[safe]\n${lines.join('\n')}\n`);
        const grants = async (): Promise<string[]> =>
          (
            await git.execFileAsync(
              'git',
              ['config', '--global', '--null', '--get-all', 'safe.directory'],
              {
                maxBuffer: 16 * 1024 * 1024,
              }
            )
          ).stdout
            .split('\0')
            .slice(0, -1);

        expect(await git.addSafeDirectory(checkout)).toBe(true);
        expect(await grants()).toEqual([...others, checkout]);

        await git.removeSafeDirectory(checkout);
        expect(await grants()).toEqual(others);
      } finally {
        restoreEnvironment();
      }
    });

    test.each(['first grant', 'repair'] as const)(
      'a %s waits for a held global config lock and never removes it',
      async write => {
        execSpy.mockRestore();
        const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'git-safe-held-'))));
        const configPath = join(root, 'gitconfig');
        const restoreEnvironment = saveEnvironment(
          'GIT_CONFIG_GLOBAL',
          'GIT_TEST_ASSUME_DIFFERENT_OWNER'
        );
        // Git refuses the new path on ownership, so the global config is written.
        Object.assign(process.env, {
          GIT_CONFIG_GLOBAL: configPath,
          GIT_TEST_ASSUME_DIFFERENT_OWNER: '1',
        });
        try {
          // A reset entry sends the write through the lock-taking repair.
          await writeFile(configPath, write === 'repair' ? '[safe]\n\tdirectory = \n' : '');
          const lock = `${configPath}.lock`;
          // Stands in for another setup's `git config --global` holding the lock.
          await writeFile(lock, 'held by another process');
          const checkout = repo(join(root, 'worktree'));
          let settled = false;
          const adding = git.addSafeDirectory(checkout).finally(() => (settled = true));
          await Bun.sleep(600);
          expect(settled).toBe(false);
          expect(await readFile(lock, 'utf8')).toBe('held by another process');
          await rm(lock);

          await adding;
          const { stdout } = await git.execFileAsync('git', [
            'config',
            '--global',
            '--get-all',
            'safe.directory',
          ]);
          expect(stdout.trim().split('\n').at(-1)).toBe(checkout);
        } finally {
          restoreEnvironment();
        }
      }
    );

    // Runs on every platform: git itself judges ownership, by owner SID on Windows.
    test('concurrent worktree setups under a directory this user owns all succeed', async () => {
      execSpy.mockRestore();
      const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'git-safe-race-'))));
      const configPath = join(root, 'gitconfig');
      const restoreEnvironment = saveEnvironment('GIT_CONFIG_GLOBAL');
      process.env.GIT_CONFIG_GLOBAL = configPath;
      try {
        await writeFile(configPath, '[user]\n\tname = other-process\n');
        const worktrees = Array.from({ length: 8 }, (_, i) => repo(join(root, `worktree-${i}`)));
        await Promise.all(worktrees.map(path => git.addSafeDirectory(path)));
        expect(await readFile(configPath, 'utf8')).toBe('[user]\n\tname = other-process\n');
        // Git trusts a repository its own user created without any grant.
        await git.execFileAsync('git', ['init', '--quiet', worktrees[0]]);
        await git.execFileAsync('git', ['-C', worktrees[0], 'status', '--porcelain']);
      } finally {
        restoreEnvironment();
      }
    });

    test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
      'a new path under a symlink into a root-owned directory keeps its grant',
      async () => {
        execSpy.mockRestore();
        const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'git-safe-link-'))));
        const configPath = join(root, 'gitconfig');
        const restoreEnvironment = saveEnvironment('GIT_CONFIG_GLOBAL');
        process.env.GIT_CONFIG_GLOBAL = configPath;
        try {
          await writeFile(configPath, '');
          // The link is this user's; the directory the checkout would land in is root's.
          await symlink('/usr', join(root, 'link'));
          const checkout = repo(join(root, 'link', 'checkout'));
          await git.addSafeDirectory(checkout);
          const { stdout } = await git.execFileAsync('git', [
            'config',
            '--global',
            '--get-all',
            'safe.directory',
          ]);
          expect(stdout.trim()).toBe(checkout);
        } finally {
          restoreEnvironment();
        }
      }
    );
  });

  describe('addSafeDirectory error handling', () => {
    let execSpy: Mock<typeof git.execFileAsync>;

    beforeEach(() => {
      execSpy = spyOn(git, 'execFileAsync');
    });

    afterEach(() => {
      execSpy.mockRestore();
    });

    test('throws and logs when git config fails', async () => {
      execSpy.mockRejectedValue(new Error('fatal: could not lock config file'));

      await expect(git.addSafeDirectory(repo('/workspace/repo'))).rejects.toThrow(
        "Failed to add safe directory '/workspace/repo': fatal: could not lock config file"
      );
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.objectContaining({ path: '/workspace/repo' }),
        'add_safe_directory_failed'
      );
    });

    test('fails after one attempt and keeps git error when config write exits with code 4', async () => {
      let writeCalls = 0;
      const writeFailure = new git.GitFailure(
        'unclassified',
        'error: could not write config file /home/user/.gitconfig: Device or resource busy',
        {
          code: 4,
          stderr:
            'error: could not write config file /home/user/.gitconfig: Device or resource busy\n',
        }
      );
      execSpy.mockImplementation(async (_file, args) => {
        if (args.includes('rev-parse')) throw new Error('dubious ownership');
        if (args.includes('--get-all')) return output();
        if (args.includes('--replace-all')) {
          writeCalls++;
          throw writeFailure;
        }
        return output();
      });

      const failure = await git
        .addSafeDirectory(repo('/workspace/repo'))
        .catch((error: unknown) => error);
      expect(writeCalls).toBe(1);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).cause).toBe(writeFailure);
      expect((failure as Error).message).not.toContain('attempts');
    });

    test.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
      'fails after one attempt when the global config directory is not writable',
      async () => {
        execSpy.mockRestore();
        const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'git-safe-ro-'))));
        const configDir = join(root, 'readonly');
        const configPath = join(configDir, 'gitconfig');
        await realMkdir(configDir);
        await writeFile(configPath, '');
        await chmod(configDir, 0o555);
        const restoreEnvironment = saveEnvironment('GIT_CONFIG_GLOBAL');
        process.env.GIT_CONFIG_GLOBAL = configPath;
        const realExec = git.execFileAsync;
        let writeCalls = 0;
        execSpy = spyOn(git, 'execFileAsync').mockImplementation(async (file, args, options) => {
          if (args.includes('--replace-all')) writeCalls++;
          return realExec(file, args, options);
        });
        try {
          const failure = await git
            .addSafeDirectory(repo('/usr/share'))
            .catch((error: unknown) => error);
          expect(writeCalls).toBe(1);
          expect(failure).toBeInstanceOf(Error);
          expect((failure as Error).message).not.toContain('attempts');
          expect((failure as Error).cause).toBeInstanceOf(git.GitFailure);
        } finally {
          await chmod(configDir, 0o755);
          restoreEnvironment();
        }
      }
    );

    // A checkout path that does not exist yet is probed with `git init` first.
    test.each([
      { check: 'checkout', checkoutExists: true, timesOut: 1 },
      { check: 'repository', checkoutExists: true, timesOut: 2 },
      { check: 'new checkout path', checkoutExists: false, timesOut: 1 },
    ])(
      'a timed-out $check ownership check reaches the caller before any config call',
      async ({ checkoutExists, timesOut }) => {
        const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'git-safe-timeout-')));
        const checkout = join(root, 'checkout');
        const repository = join(root, 'repository');
        await realMkdir(repository);
        if (checkoutExists) await realMkdir(checkout);
        const timeout = new git.GitFailure('timeout', 'injected timeout');
        let calls = 0;
        execSpy.mockImplementation(async () => {
          if (++calls === timesOut) throw timeout;
          return output();
        });

        await expect(git.addSafeDirectory(repo(checkout), repo(repository))).rejects.toMatchObject({
          cause: timeout,
        });
        expect(execSpy.mock.calls.filter(([, args]) => args.includes('config'))).toEqual([]);
      }
    );
  });

  describe('trustRegisteredPath', () => {
    const grants = async (): Promise<string[]> => {
      try {
        const { stdout } = await git.execFileAsync('git', [
          'config',
          '--global',
          '--get-all',
          'safe.directory',
        ]);
        return stdout.trim().split('\n');
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 1) return [];
        throw error;
      }
    };

    const withScratchConfig = async (
      body: (root: string) => Promise<void>,
      differentOwner: boolean
    ): Promise<void> => {
      const root = trackTempRoot(await realpath(await mkdtemp(join(tmpdir(), 'archon-trust-'))));
      const restoreEnvironment = saveEnvironment(
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_TEST_ASSUME_DIFFERENT_OWNER'
      );
      process.env.GIT_CONFIG_GLOBAL = join(root, 'gitconfig');
      // CI runner images trust every path in the system config (safe.directory = *).
      process.env.GIT_CONFIG_NOSYSTEM = '1';
      try {
        await git.execFileAsync('git', ['init', '-q', join(root, 'repo')]);
        await realMkdir(join(root, 'plain'));
        if (differentOwner) process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = '1';
        await body(root);
      } finally {
        restoreEnvironment();
      }
    };

    test('grants exactly a repo git refuses only for its owner', async () => {
      await withScratchConfig(async root => {
        const repoPath = join(root, 'repo');
        const probe = (): Promise<unknown> =>
          git.execFileAsync('git', ['-C', repoPath, 'rev-parse', '--git-dir']);
        await expect(probe()).rejects.toThrow();
        await git.trustRegisteredPath(repoPath);
        await probe();
        expect(await grants()).toEqual([repoPath]);
      }, true);
    });

    test('never grants a path that is not a repository', async () => {
      await withScratchConfig(async root => {
        await git.trustRegisteredPath(join(root, 'plain'));
        await git.trustRegisteredPath(join(root, 'missing'));
        expect(await grants()).toEqual([]);
      }, true);
    });

    test('writes nothing for a repo git already accepts', async () => {
      await withScratchConfig(async root => {
        await git.trustRegisteredPath(join(root, 'repo'));
        expect(await grants()).toEqual([]);
      }, false);
    });
  });
});
