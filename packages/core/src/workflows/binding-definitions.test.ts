import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { disposeWorkflowSource } from '@archon/workflows/run-source';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { Codebase } from '../schemas/codebase';
import { captureBindingDefinitions } from './binding-definitions';
import { discoverBindingWorkflows } from './checked-binding-workflows';
import { DefinitionSourceError, withOneDefinitionsRead } from './definition-source';
import type { WorkflowHost } from './host-store';

const track = trackTempRoots();

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', '-C', cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

/**
 * A remote that serves only `token`, by default the run-as user's, standing in for a private GitHub
 * repository: its upload-pack, which serves every remote read (ls-remote and fetch),
 * records the GH_TOKEN each read ran with and refuses any other. git strips
 * GIT_CONFIG_PARAMETERS from a local upload-pack's env, so the helper is not visible here;
 * the real-git proof that the run-as user's env makes git present the token over HTTPS is
 * in github-token-policy.test.ts.
 */
function privateProject(token = 'ghu_runas'): { checkout: string; reads: () => string[] } {
  const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-binding-fetch-'))));
  const remote = join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '--initial-branch=dev', remote);
  const checkout = join(root, 'checkout');
  git(root, 'clone', '-q', remote, checkout);
  mkdirSync(join(checkout, '.archon', 'workflows'), { recursive: true });
  writeFileSync(join(checkout, '.archon', 'workflows', 'stage.yaml'), 'name: stage\n');
  git(checkout, 'add', '-A');
  git(checkout, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  git(checkout, 'push', '-q', 'origin', 'dev');
  const record = join(root, 'remote-reads');
  writeFileSync(record, '');
  // git runs uploadpack through sh, which strips the backslashes from a Windows path;
  // Git for Windows' sh accepts D:/... instead.
  const shPath = (path: string): string => path.replaceAll('\\', '/');
  const uploadPack = join(root, 'upload-pack');
  writeFileSync(
    uploadPack,
    `#!/bin/sh\nprintf 'token=%s\\n' "$GH_TOKEN" >> '${shPath(record)}'\n` +
      `[ "$GH_TOKEN" = ${token} ] || { echo 'repository not found' >&2; exit 1; }\n` +
      'exec git-upload-pack "$@"\n'
  );
  chmodSync(uploadPack, 0o755);
  git(checkout, 'config', 'remote.origin.uploadpack', shPath(uploadPack));
  return { checkout, reads: () => readFileSync(record, 'utf8').split('\n').filter(Boolean) };
}

describe('a binding start fired from a scrubbed node', () => {
  const saved = {
    GH_TOKEN: process.env.GH_TOKEN,
    GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
    ARCHON_GIT_CREDENTIAL_PORT: process.env.ARCHON_GIT_CREDENTIAL_PORT,
    ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK,
  };
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const host = {
    deps: {
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: async (userId: string) =>
        userId === 'connected' ? 'ghu_runas' : undefined,
      // The item records its own landing branch.
      store: { getCodebase: async () => null, getItemLanding: async () => ({ branch: 'dev' }) },
      loadConfig: async () => ({
        assistant: 'claude' as const,
        assistants: { claude: {}, codex: {} },
        commands: {},
      }),
      providers: providerRegistry,
    },
  } as unknown as WorkflowHost;

  const item = { id: 'item-1', projectKey: 'project', key: 'issue-1' };

  // No configured default branch: the base is detected from the remote, a read of its own.
  const capture = (
    checkout: string,
    runAsUserId: string,
    onItem: typeof item | null = null,
    deps: Partial<WorkflowHost['deps']> = {},
    defaultBranch: string | null = null
  ) =>
    captureBindingDefinitions(
      { ...host, deps: { ...host.deps, ...deps } },
      {
        runAsUserId,
        launch: { cwd: checkout, workflowName: 'stage', isolation: { kind: 'default' } },
      } as ResourceStartBindingIntent,
      checkout,
      {
        kind: 'repo',
        name: 'project',
        default_cwd: checkout,
        default_branch: defaultBranch,
        repository_url: 'https://github.com/acme/project',
      } as Codebase,
      onItem,
      null
    ).then(captured => captured.source);

  const scrubCaller = (): void => {
    // The node's own run is scrubbed: no token, every git credential helper reset.
    process.env.GH_TOKEN = '';
    process.env.GIT_CONFIG_PARAMETERS = "'credential.helper='";
  };

  test("reads the remote with the run-as user's token, leaving the caller scrubbed", async () => {
    for (const onItem of [null, item]) {
      const { checkout, reads } = privateProject();
      scrubCaller();

      const source = await capture(checkout, 'connected', onItem);
      await disposeWorkflowSource({ captureRoot: source.anchor.root });

      // Default-branch detection, or the item's landing check, and then the fetch.
      expect(reads()).toEqual(['token=ghu_runas', 'token=ghu_runas']);
      expect(process.env.GH_TOKEN).toBe('');
      expect(process.env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper='");
    }
  }, 30_000);

  const app = (resolveInstallationToken: () => Promise<string>) => ({
    githubApp: () => ({
      resolveInstallationToken,
      installCliShim: () => '/archon/bin/gh-shim',
      installCredentialHelper: () => '/archon/bin/git-credential-archon',
    }),
  });

  test('a connected run-as user needs no App: a failing one does not stop the capture', async () => {
    const { checkout, reads } = privateProject();
    scrubCaller();

    const source = await capture(
      checkout,
      'connected',
      null,
      app(async () => {
        throw new Error('the App is not installed on acme/project');
      })
    );
    await disposeWorkflowSource({ captureRoot: source.anchor.root });

    expect(reads()).toEqual(['token=ghu_runas', 'token=ghu_runas']);
  }, 30_000);

  test('with per-user GitHub off, reads the remote with the App token', async () => {
    const { checkout, reads } = privateProject('ghs_app');
    scrubCaller();
    process.env.ARCHON_GIT_CREDENTIAL_PORT = '3090';

    const source = await capture(checkout, 'connected', null, {
      ...app(async () => 'ghs_app'),
      isPerUserGitHubEnabled: () => false,
    });
    await disposeWorkflowSource({ captureRoot: source.anchor.root });

    expect(reads()).toEqual(['token=ghs_app', 'token=ghs_app']);
  }, 30_000);

  test("refuses when the run-as user has no token, reading with the scrub, not the caller's token", async () => {
    const { checkout, reads } = privateProject();
    // A caller that does hold a login, such as a host terminal.
    process.env.GH_TOKEN = 'ghu_runas';

    const error = await capture(checkout, 'unconnected').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    expect(reads()).toEqual(['token=']);
  }, 30_000);

  /** The refusal of a start that cannot read its remote, with git's own reason in it once. */
  const refusal = async (...start: Parameters<typeof capture>): Promise<string> => {
    const error = await capture(...start).catch((caught: unknown) => caught);
    if (!(error instanceof DefinitionSourceError)) throw error;
    expect(error.message.split('repository not found')).toHaveLength(2);
    // The base branch is not the problem, so naming one is never the advice.
    expect(error.message).not.toContain('--base');
    expect(error.message).not.toContain('worktree.baseBranch');
    return error.message;
  };

  test('tells an unconnected run-as user to connect GitHub, whatever names the base', async () => {
    const { checkout } = privateProject();
    scrubCaller();

    for (const message of [
      await refusal(checkout, 'unconnected'),
      await refusal(checkout, 'unconnected', null, {}, 'dev'),
      await refusal(checkout, 'unconnected', item, {}, 'dev'),
    ]) {
      expect(message).toContain('`archon auth github`');
      expect(message).toContain('Web UI Settings page');
      // The advice survives where a refusal is cut from its end.
      expect(message.split('\n')[0]).toContain('`archon auth github`');
    }
  }, 30_000);

  test('does not tell a user to connect when the remote was not read with the scrub', async () => {
    // A token no identity here has, so every read fails.
    const { checkout } = privateProject('ghu_other');
    scrubCaller();

    const connected = await refusal(checkout, 'connected');
    expect(connected).not.toContain('auth github');
    expect(connected).not.toContain('ghu_runas');
    const off = { isPerUserGitHubEnabled: () => false };
    expect(await refusal(checkout, 'unconnected', null, off)).not.toContain('auth github');
    process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK = 'true';
    expect(await refusal(checkout, 'unconnected')).not.toContain('auth github');
  }, 30_000);

  test('does not tell an unconnected user to connect when the remote was read', async () => {
    // Serves a read with no token, as a public repository does.
    const { checkout } = privateProject('""');
    scrubCaller();

    const error = await capture(checkout, 'unconnected', null, {}, 'missing').catch(
      (caught: unknown) => caught
    );

    expect((error as Error).message).toContain("Base branch 'missing' not found on remote");
    expect((error as Error).message).not.toContain('auth github');
  }, 30_000);

  /** The check of one binding per run-as user on `checkout`, read as one operation. */
  const check = async (
    checkout: string,
    users: readonly string[],
    deps: Partial<WorkflowHost['deps']> = {},
    registered = true
  ) => {
    const operation = withOneDefinitionsRead({
      loadConfig: host.deps.loadConfig,
      githubDeps: () => ({ ...host.deps, ...deps }),
      isKnownUser: async () => true,
      projectOf: async () =>
        registered
          ? {
              id: 'cb-1',
              kind: 'repo' as const,
              name: 'project',
              default_cwd: checkout,
              // As in `capture`: detecting it is a read of its own, before the fetch.
              default_branch: null,
              repository_url: 'https://github.com/acme/project',
              storage_key: null,
            }
          : null,
    });
    const verdicts = [];
    for (const runAsUserId of users)
      verdicts.push(
        await discoverBindingWorkflows(
          {
            file: 'stage.json',
            binding: {
              runAsUserId,
              launch: { cwd: checkout, workflowName: 'stage', isolation: { kind: 'default' } },
            },
          },
          operation
        )
      );
    return verdicts.map(read => ('refused' in read ? read.refused : null));
  };

  test("a binding's check reads the remote as its run-as user, as its start does", async () => {
    // The host's login works; the run-as user is not connected.
    const hostOnly = privateProject('ghu_host');
    process.env.GH_TOKEN = 'ghu_host';
    const [refused] = await check(hostOnly.checkout, ['unconnected']);
    const problem = refused?.problem ?? '';
    // The same failure; only the check knows its binding, so its fix names the run-as user.
    const [failure = ''] = (await refusal(hostOnly.checkout, 'unconnected')).split('. Fix: ');
    expect(problem).toStartWith(failure);
    expect(problem).toContain('`archon auth github`');
    expect(problem).toContain('Web UI Settings page');
    expect(refused?.fix).toContain('`archon auth github`');
    expect(refused?.fix).toContain("'unconnected'");
    expect(new Set(hostOnly.reads())).toEqual(new Set(['token=']));

    // The host's login has no access; the run-as user is connected.
    const userOnly = privateProject();
    expect(await check(userOnly.checkout, ['connected'])).toEqual([null]);
    const source = await capture(userOnly.checkout, 'connected');
    await disposeWorkflowSource({ captureRoot: source.anchor.root });
    expect(userOnly.reads()).toEqual(Array(4).fill('token=ghu_runas'));
  }, 30_000);

  test('bindings checked together are each judged as their own user, sharing only reads of one identity', async () => {
    for (const users of [
      ['connected', 'unconnected', 'connected'],
      ['unconnected', 'connected', 'connected'],
    ]) {
      const { checkout, reads } = privateProject();
      const verdicts = await check(checkout, users);
      expect(verdicts.map(verdict => verdict === null)).toEqual(
        users.map(user => user === 'connected')
      );
      expect(reads().filter(read => read === 'token=ghu_runas')).toHaveLength(2);
    }

    // With per-user GitHub off every user reads as the install, so they share one fetch.
    const { checkout, reads } = privateProject('ghu_host');
    process.env.GH_TOKEN = 'ghu_host';
    const off = { isPerUserGitHubEnabled: () => false };
    expect(await check(checkout, ['connected', 'unconnected'], off)).toEqual([null, null]);
    expect(reads()).toEqual(['token=ghu_host', 'token=ghu_host']);
  }, 30_000);

  test('a check reads a checkout no project is registered at with the scrub too', async () => {
    const { checkout, reads } = privateProject('ghu_host');
    process.env.GH_TOKEN = 'ghu_host';

    const [refused] = await check(checkout, ['unconnected'], {}, false);

    expect(refused?.fix).toContain('`archon auth github`');
    expect(new Set(reads())).toEqual(new Set(['token=']));
  }, 30_000);

  test("a GitHub identity that cannot be resolved is that binding's problem, not a failed check", async () => {
    const { checkout, reads } = privateProject('""');
    const failing = {
      ...app(async () => {
        throw new Error('the App is not installed on acme/project');
      }),
      isPerUserGitHubEnabled: () => false,
    };

    const [refused] = await check(checkout, ['connected'], failing);

    expect(refused?.problem).toContain('the App is not installed on acme/project');
    expect(reads()).toEqual([]);
  }, 30_000);

  test("a project's missing default branch names the command that changes it", async () => {
    const { checkout } = privateProject();
    scrubCaller();

    const error = await captureBindingDefinitions(
      host,
      {
        runAsUserId: 'connected',
        launch: { cwd: checkout, workflowName: 'stage', isolation: { kind: 'default' } },
      } as ResourceStartBindingIntent,
      checkout,
      {
        id: 'cb-1',
        kind: 'repo',
        name: 'acme/widget',
        default_cwd: checkout,
        default_branch: 'missing',
        repository_url: null,
      } as Codebase,
      null,
      null
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    const message = (error as Error).message;
    expect(message).toContain('origin/missing');
    expect(message).toContain('archon project set --project "cb-1" --base-branch <branch>');
  }, 30_000);
});

describe('a binding start whose workflow pins itself in place on the base', () => {
  const host = {
    deps: {
      store: { getCodebase: async () => null },
      loadConfig: async () => ({
        assistant: 'claude' as const,
        assistants: { claude: {}, codex: {} },
        commands: {},
      }),
      providers: providerRegistry,
    },
  } as unknown as WorkflowHost;
  const stage = (description: string, pinned: boolean) =>
    `name: stage\ndescription: ${description}\n${pinned ? 'worktree:\n  enabled: false\n' : ''}nodes:\n  - id: one\n    bash: echo one\n`;

  /** A checkout whose committed `stage` the base has since replaced, unpulled. */
  function project(checkoutPinned: boolean): string {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-binding-pinned-'))));
    const remote = join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '--initial-branch=dev', remote);
    const commit = (clone: string, description: string, pinned: boolean): void => {
      mkdirSync(join(clone, '.archon', 'workflows'), { recursive: true });
      writeFileSync(join(clone, '.archon', 'workflows', 'stage.yaml'), stage(description, pinned));
      git(clone, 'add', '-A');
      git(clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', description);
      git(clone, 'push', '-q', 'origin', 'dev');
    };
    const checkout = join(root, 'checkout');
    git(root, 'clone', '-q', remote, checkout);
    commit(checkout, 'checkout', checkoutPinned);
    const other = join(root, 'other');
    git(root, 'clone', '-q', remote, other);
    commit(other, 'landed', true);
    return checkout;
  }

  const capture = (checkout: string) =>
    captureBindingDefinitions(
      host,
      {
        runAsUserId: 'user',
        launch: { cwd: checkout, workflowName: 'stage', isolation: { kind: 'default' } },
      } as ResourceStartBindingIntent,
      checkout,
      {
        kind: 'repo',
        name: 'project',
        default_cwd: checkout,
        default_branch: 'dev',
        repository_url: null,
      } as Codebase,
      null,
      null
    );

  test("reads the checkout as it is, as the binding's check does", async () => {
    const checkout = project(true);

    const { source, discovered } = await capture(checkout);
    await disposeWorkflowSource({ captureRoot: source.anchor.root });

    expect(source.definitions).toEqual({ from: 'checkout', checkout });
    const started = discovered.workflows.find(entry => entry.workflow.name === 'stage');
    expect(started?.workflow.description).toBe('checkout');
  });

  test("refuses when the checkout's copy would get a worktree", async () => {
    const checkout = project(false);

    const error = await capture(checkout).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DefinitionSourceError);
    expect((error as Error).message).toContain("Workflow 'stage' runs in place on the base branch");
  });
});

describe("a remote read as the run-as user in a process serving the engine's credential", () => {
  const keys = [
    'ARCHON_HOME',
    'ARCHON_GIT_CREDENTIAL',
    'ARCHON_GIT_CREDENTIAL_PORT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_TERMINAL_PROMPT',
    'GITHUB_URL',
  ];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("git presents the connected user's token and refuses the scrubbed user, never the App's", async () => {
    const root = track(realpathSync(mkdtempSync(join(tmpdir(), 'archon-remote-read-'))));
    Object.assign(process.env, {
      ARCHON_HOME: join(root, 'home'),
      // What `startGitCredentialSource` publishes for this process's own git.
      ARCHON_GIT_CREDENTIAL: 'engine.placeholder',
      ARCHON_GIT_CREDENTIAL_PORT: '3090',
      GIT_CONFIG_PARAMETERS: '',
      GIT_CONFIG_GLOBAL: join(root, 'empty.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GITHUB_URL: '',
    });
    writeFileSync(join(root, 'empty.gitconfig'), '');
    // Archon's helper, answering as the App would through a live source.
    const { execFileAsync } = await import('@archon/git');
    const { archonCredentialHelperPath, credentialHelperCommand } = await import(
      '@archon/git/credential-helper-env'
    );
    mkdirSync(join(root, 'home', 'bin'), { recursive: true });
    writeFileSync(
      archonCredentialHelperPath(),
      '#!/bin/sh\necho username=x-access-token\necho password=ghs_app\n',
      { mode: 0o755 }
    );
    // A managed clone: Archon registered its helper for the GitHub host.
    const checkout = join(root, 'checkout');
    git(root, 'init', '-q', checkout);
    git(
      checkout,
      'config',
      'credential.https://github.com.helper',
      credentialHelperCommand(archonCredentialHelperPath(), 'fall-through')
    );
    const { remoteReadIdentity } = await import('./remote-read');
    const deps = {
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: async (userId: string) =>
        userId === 'connected' ? 'ghu_runas' : undefined,
      store: { getCodebase: async () => null },
    };
    const codebase = {
      kind: 'repo' as const,
      name: 'project',
      default_cwd: checkout,
      storage_key: null,
      repository_url: 'https://github.com/acme/project',
    };
    const fill = async (userId: string): Promise<string> =>
      await execFileAsync('git', ['credential', 'fill'], {
        cwd: checkout,
        env: (await remoteReadIdentity(deps, codebase, userId)).env,
        input: 'protocol=https\nhost=github.com\npath=acme/project.git\n\n',
      }).then(
        ({ stdout }) => stdout,
        () => ''
      );

    expect(await fill('connected')).toContain('password=ghu_runas');
    expect(await fill('unconnected')).not.toContain('password=');
  });
});
