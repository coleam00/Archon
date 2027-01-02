// @archon-test-isolated
import { GIT_CREDENTIAL_ENV_KEY, GIT_CREDENTIAL_PORT_ENV } from '@archon/paths/github-token-env';
import { test, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureLogLines, trackTempRoots } from '@archon/paths/test-utils';
import { execFileAsync, resolveBashPath } from '@archon/git';
import * as subprocess from '@archon/workflows/subprocess';
import { runSubprocess } from '@archon/workflows/subprocess';
import { WorktreePostCreateError, classifyIsolationError } from '@archon/isolation';
import type { WorkflowEventInput } from '@archon/workflows/store';
import type { WorktreeCreateConfig, WorktreeSetupInput } from '@archon/isolation';
import type { IGitHubAppAuthProvider } from '../github-auth/types';

/** The project's file config `env`; a test may add to it. */
let fileEnv: Record<string, string> = {};
/** The `worktree` block of the project's `.archon/config.yaml`. */
let worktree: WorktreeCreateConfig | undefined;
mock.module('../config/config-loader', () => ({
  loadConfig: async () => ({ envVars: fileEnv }),
  loadGlobalConfig: async () => ({}),
  loadRepoConfig: async () => ({ worktree }),
}));
mock.module('../db/env-vars', () => ({
  getCodebaseEnvVars: async () => ({ PROJECT_VALUE: 'project', PRECEDENCE: 'project' }),
}));
const { createCheckoutCopySetup, createRunWorktreeSetupExecutor, executeStandaloneWorktreeSetup } =
  await import('./worktree-setup');
const trackTempRoot = trackTempRoots();
const oldHome = process.env.ARCHON_HOME;
const oldBash = process.env.ARCHON_BASH_PATH;
let root: string;
let rows: WorkflowEventInput[];
const persist = mock(async (event: WorkflowEventInput): Promise<void> => {
  rows.push(event);
});
const deps = { store: { getCodebase: async () => null, persistWorkflowEvent: persist } };
const run = { id: 'setup-run', user_id: null };
const input = (commands: string[], timeout = 300000): WorktreeSetupInput => ({
  workingPath: root,
  canonicalRepoPath: root,
  codebaseId: 'project',
  commands,
  timeout,
});

beforeEach(async () => {
  fileEnv = { FILE_VALUE: 'file', PRECEDENCE: 'file' };
  worktree = undefined;
  root = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-setup-')));
  process.env.ARCHON_HOME = join(root, 'home');
  rows = [];
  persist.mockReset();
  persist.mockImplementation(async event => {
    rows.push(event);
  });
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = oldHome;
  if (oldBash === undefined) delete process.env.ARCHON_BASH_PATH;
  else process.env.ARCHON_BASH_PATH = oldBash;
});

test('sequential setup retains redacted stdout/stderr and parent attribution', async () => {
  const secret = 'secret-value-for-setup';
  await createRunWorktreeSetupExecutor(
    deps,
    run,
    { envVars: { TOKEN: secret } },
    { parentNodeId: 'spawn', childIndex: 2 }
  )(
    input([
      `printf '%s' "$TOKEN"; printf '%s' "$TOKEN" >&2; echo first > ordered`,
      'test -f ordered; echo second',
    ])
  );
  expect(rows.map(row => row.event_type)).toEqual([
    'worktree_setup_started',
    'worktree_setup_completed',
    'worktree_setup_started',
    'worktree_setup_completed',
  ]);
  expect(
    rows.every(
      row =>
        row.workflow_run_id === run.id &&
        row.data?.parentNodeId === 'spawn' &&
        row.data?.childIndex === 2
    )
  ).toBe(true);
  expect(rows[0].data?.attemptId).toBe(rows[3].data?.attemptId);
  expect(JSON.stringify(rows)).not.toContain(secret);
  expect(rows[1].data?.stdoutTail).toContain('[REDACTED]');
  expect(rows[1].data?.stderrTail).toContain('[REDACTED]');
});

test("a copy of a run's checkout gets the project's setup, with the run's files and no git credential", async () => {
  worktree = {
    copyFiles: ['.env'],
    postCreate: [`printenv ${GIT_CREDENTIAL_ENV_KEY} > credential || true`, 'cp .env installed'],
  };
  const [project, checkout, copy] = ['project', 'checkout', 'copy'].map(name => join(root, name));
  for (const dir of [project, checkout, copy]) await mkdir(dir);
  await writeFile(join(project, '.env'), 'registered');
  await writeFile(join(checkout, '.env'), 'changed by the run');
  await execFileAsync('git', ['init', '-q'], { cwd: copy });
  const codebase = { id: 'project', kind: 'repo', name: 'p', default_cwd: project };
  await createCheckoutCopySetup({
    store: { ...deps.store, getCodebase: async () => codebase as never },
  })({
    run: { ...run, codebase_id: 'project', metadata: {} } as never,
    environment: { envVars: { [GIT_CREDENTIAL_ENV_KEY]: 'run-credential' } },
    checkout,
    copy,
  });
  expect(await readFile(join(copy, 'installed'), 'utf8')).toBe('changed by the run');
  expect((await readFile(join(copy, 'credential'), 'utf8')).trim()).toBe('');
});

test.each([
  ['the token of a connected user', 'connected', 'password=user-token'],
  ['no login for a user without a connection', 'unconnected', ''],
])('submodules in a copy are fetched with %s', async (_name, userId, expected) => {
  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const [hostConfig, library, project, copy] = ['gitconfig', 'library', 'project', 'copy'].map(
    name => join(root, name)
  );
  // The host's own login, which must not answer.
  await writeFile(
    hostConfig,
    `[user]
  name = t
  email = t@t
[protocol "file"]
  allow = always
[credential "https://github.com"]
  helper = "!printf 'username=operator\\npassword=host-login\\n' #"
`
  );
  const before = { ...process.env };
  process.env.GIT_CONFIG_GLOBAL = hostConfig;
  process.env.GIT_TERMINAL_PROMPT = '0';
  try {
    for (const dir of [library, project]) {
      await mkdir(dir);
      await git(dir, 'init', '-q');
      await git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
    }
    await git(project, 'submodule', '--quiet', 'add', library, 'library');
    await git(project, 'commit', '-qm', 'library');
    await git(project, 'worktree', 'add', '-q', '--detach', copy);
    // Git runs this in the submodule in place of its checkout, with the fetch's environment.
    await git(
      copy,
      'config',
      'submodule.library.update',
      `!printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill > '${root}/login'; true`
    );
    const codebase = { id: 'project', kind: 'repo', name: 'p', default_cwd: project };
    await createCheckoutCopySetup({
      store: { ...deps.store, getCodebase: async () => codebase as never },
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: async id => (id === 'connected' ? 'user-token' : undefined),
    })({
      run: { ...run, user_id: userId, codebase_id: 'project', metadata: {} } as never,
      environment: {},
      checkout: project,
      copy,
    });
  } finally {
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT'])
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
  }
  const login = await readFile(join(root, 'login'), 'utf8');
  expect(login.split('\n').find(line => line.startsWith('password=')) ?? '').toBe(expected);
});

test('host bash and setup receive the same managed environment without loading a copied .env', async () => {
  await writeFile(join(root, '.env'), 'TARGET_ONLY=ambient-target-secret\n');
  const envVars = { FILE_VALUE: 'file', PROJECT_VALUE: 'managed', PRECEDENCE: 'project' };
  const probe =
    'printf "%s|%s|%s|%s" "$FILE_VALUE" "$PROJECT_VALUE" "$PRECEDENCE" "${TARGET_ONLY-unset}"';
  const bash = await runSubprocess({ kind: 'host' }, resolveBashPath(), ['-c', probe], {
    cwd: root,
    env: envVars,
    timeout: 300000,
    retention: { standalone: true },
  });
  await createRunWorktreeSetupExecutor(deps, run, { envVars })(input([probe]));
  expect(rows[1].data?.stdoutTail).toBe(bash.stdout);
  expect(bash.stdout).toBe('file|managed|project|unset');
});

test('standalone setup merges project variables over file configuration', async () => {
  await executeStandaloneWorktreeSetup(
    input(['printf "%s|%s|%s" "$FILE_VALUE" "$PROJECT_VALUE" "$PRECEDENCE" > environment'])
  );
  expect(await readFile(join(root, 'environment'), 'utf8')).toBe('file|project|project');
  expect(rows).toHaveLength(0);
});

test('standalone setup reads the project PostHog host, with telemetry off for the archon it runs', async () => {
  fileEnv.POSTHOG_HOST = 'https://repo.test';
  await executeStandaloneWorktreeSetup(
    input(['printf "%s|%s" "$POSTHOG_HOST" "$ARCHON_TELEMETRY_PARENT_OFF" > environment'])
  );
  expect(await readFile(join(root, 'environment'), 'utf8')).toBe('https://repo.test|1');
});

test("standalone and run setup keep the operator's home whatever the project's env names", async () => {
  const project = {
    ARCHON_HOME: '/project/home',
    ARCHON_DOCKER: 'true',
    WORKSPACE_PATH: '/workspace',
  };
  const probe = 'printf "%s|%s|%s" "$ARCHON_HOME" "$ARCHON_DOCKER" "$WORKSPACE_PATH" > environment';
  const expected = `${process.env.ARCHON_HOME}|false|/workspace`;
  Object.assign(fileEnv, project);
  await executeStandaloneWorktreeSetup(input([probe]));
  expect(await readFile(join(root, 'environment'), 'utf8')).toBe(expected);
  await createRunWorktreeSetupExecutor(deps, run, { envVars: project })(
    input([`rm environment; ${probe}`])
  );
  expect(await readFile(join(root, 'environment'), 'utf8')).toBe(expected);
});

test('setup stdin is empty rather than waiting for its timeout', async () => {
  await createRunWorktreeSetupExecutor(
    deps,
    run,
    {}
  )(input(['if read value; then exit 1; else echo empty; fi'], 2000));
  expect(rows[1].event_type).toBe('worktree_setup_completed');
  expect(rows[1].data?.stdoutTail).toBe('empty');
});

test('first nonzero exit stops setup and is not reclassified from output prose', async () => {
  const error = await createRunWorktreeSetupExecutor(
    deps,
    run,
    {}
  )(input(['echo "timeout permission denied" >&2; exit 7', 'touch should-not-exist'])).catch(
    (error: unknown) => error
  );
  expect(error).toBeInstanceOf(WorktreePostCreateError);
  if (!(error instanceof WorktreePostCreateError)) throw new Error('Expected typed setup failure');
  expect(error.failureKind).toBe('exit');
  expect(error.exitCode).toBe(7);
  expect(classifyIsolationError(error)).toContain('exit code 7');
  expect(rows.map(row => row.event_type)).toEqual([
    'worktree_setup_started',
    'worktree_setup_failed',
  ]);
  expect(rows[1].data?.stderrTail).toContain('timeout permission denied');
});

test('timeout is distinct and bounds a command that ignores SIGTERM', async () => {
  const startedAt = Date.now();
  const error = await createRunWorktreeSetupExecutor(
    deps,
    run,
    {}
  )(input(["trap '' TERM; sleep 5"], 30)).catch((error: unknown) => error);
  expect(Date.now() - startedAt).toBeLessThan(3000);
  expect(error).toBeInstanceOf(WorktreePostCreateError);
  expect(rows[1].data?.failureKind).toBe('timeout');
  expect(rows[1].data?.message).toContain('30 ms');
});

for (const background of [false, true]) {
  test(`timeout ends a ${background ? 'background' : 'foreground'} descendant`, async () => {
    const descendant =
      "trap '' TERM INT; touch ready; while [ ! -f go ]; do sleep 0.01; done; touch leaked";
    const command = background
      ? `bash -c "${descendant}" & wait`
      : `true; bash -c "${descendant}"; true`;
    try {
      await expect(
        createRunWorktreeSetupExecutor(
          deps,
          run,
          {}
        )(
          // The timeout runs from process spawn, so it must outlast a loaded machine's spawn
          // of the nested shell that creates `ready`.
          input([command], 1500)
        )
      ).rejects.toBeInstanceOf(WorktreePostCreateError);
      expect(await Bun.file(join(root, 'ready')).exists()).toBe(true);
      expect(rows[1].data?.failureKind).toBe('timeout');
      await writeFile(join(root, 'go'), '');
      await Bun.sleep(300);
      expect(await Bun.file(join(root, 'leaked')).exists()).toBe(false);
    } finally {
      // Release a survivor even when running this regression against the old executor.
      await writeFile(join(root, 'go'), '');
      await Bun.sleep(100);
    }
  });
}

// The Windows stop cannot end leftovers once the command's exit was observed.
test.skipIf(process.platform === 'win32').each([
  { exitCode: 0, redirect: false },
  { exitCode: 3, redirect: false },
  { exitCode: 0, redirect: true },
])(
  'command exit $exitCode ends leftovers (redirected output: $redirect)',
  async ({ exitCode, redirect }) => {
    try {
      const error = await createRunWorktreeSetupExecutor(
        deps,
        run,
        {}
      )(
        input(
          [
            `bash -c 'touch ready; while [ ! -f go ]; do sleep 0.01; done; touch leaked' ${redirect ? '>/dev/null 2>&1' : ''} & while [ ! -f ready ]; do sleep 0.01; done; echo started; exit ${exitCode}`,
          ],
          2000
        )
      ).catch((error: unknown) => error);
      if (exitCode === 0) {
        expect(error).toBeUndefined();
        expect(rows[1].event_type).toBe('worktree_setup_completed');
      } else {
        expect(error).toBeInstanceOf(WorktreePostCreateError);
        expect(rows[1].data?.failureKind).toBe('exit');
        expect(rows[1].data?.exitCode).toBe(exitCode);
      }
      await writeFile(join(root, 'go'), '');
      await Bun.sleep(300);
      expect(await Bun.file(join(root, 'leaked')).exists()).toBe(false);
    } finally {
      await writeFile(join(root, 'go'), '');
      await Bun.sleep(100);
    }
  }
);

test('an invalid configured bash path records a spawn failure', async () => {
  process.env.ARCHON_BASH_PATH = join(root, 'missing-bash');
  await expect(createRunWorktreeSetupExecutor(deps, run, {})(input(['true']))).rejects.toThrow(
    'ARCHON_BASH_PATH'
  );
  expect(rows[1].data?.failureKind).toBe('spawn');
});

test('start audit failure prevents execution', async () => {
  persist.mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(
    createRunWorktreeSetupExecutor(deps, run, {})(input(['touch must-not-run']))
  ).rejects.toThrow('audit unavailable');
  expect(await Bun.file(join(root, 'must-not-run')).exists()).toBe(false);
});

test('terminal audit failure aborts success and prevents later commands', async () => {
  persist.mockImplementation(async event => {
    if (event.event_type === 'worktree_setup_completed')
      throw new Error('terminal audit unavailable');
    rows.push(event);
  });
  await expect(
    createRunWorktreeSetupExecutor(deps, run, {})(input(['true', 'touch must-not-run']))
  ).rejects.toThrow('terminal audit unavailable');
  expect(await Bun.file(join(root, 'must-not-run')).exists()).toBe(false);
});

test('a failed command and failed audit both remain visible without leaking credentials', async () => {
  persist.mockImplementation(async event => {
    if (event.event_type === 'worktree_setup_failed') throw new Error('failure audit unavailable');
    rows.push(event);
  });
  const secret = 'secret-setup-failure';
  const error = await createRunWorktreeSetupExecutor(deps, run, { envVars: { TOKEN: secret } })(
    input([`echo ${secret}; echo "$TOKEN" >&2; exit 9`])
  ).catch((error: unknown) => error);
  expect(error).toBeInstanceOf(WorktreePostCreateError);
  expect(String(error)).toContain('exit code 9');
  expect(String(error)).toContain('failure audit unavailable');
  expect(JSON.stringify(error)).not.toContain(secret);
  if (error instanceof WorktreePostCreateError && error.cause instanceof AggregateError)
    expect(error.cause.errors.map(String).join(' ')).not.toContain(secret);
});

test('output overflow has its own failure kind and retains bounded evidence', async () => {
  // A small limit, so the overflow does not take a 64 MiB write.
  const limitBytes = 64 * 1024;
  const original = subprocess.runSubprocess;
  const spy = spyOn(subprocess, 'runSubprocess').mockImplementation((context, cmd, args, options) =>
    original(context, cmd, args, { ...options, outputLimitBytes: limitBytes })
  );
  try {
    await expect(
      createRunWorktreeSetupExecutor(
        deps,
        run,
        {}
      )(input([`head -c ${limitBytes + 1} /dev/zero | tr '\\0' x`]))
    ).rejects.toThrow('output_limit');
  } finally {
    spy.mockRestore();
  }
  expect(rows[1].data?.failureKind).toBe('output_limit');
  expect(rows[1].data?.stdoutTail).toBe(`…[truncated to last 2000 chars]\n${'x'.repeat(2000)}`);
});

test('successful setup uses marked stream tails and omits whitespace-only evidence', async () => {
  await createRunWorktreeSetupExecutor(
    deps,
    run,
    {}
  )(input(["printf '%2200s' x | tr ' ' x; printf '   \n' >&2"]));
  expect(rows[1].data?.stdoutTail).toBe(`…[truncated to last 2000 chars]\n${'x'.repeat(2000)}`);
  expect(rows[1].data?.stderrTail).toBeUndefined();
});

// Windows has no POSIX signals: Git Bash's `kill -TERM $$` does not terminate the shell.
test.skipIf(process.platform === 'win32')(
  'a command terminated by a signal is an execution failure',
  async () => {
    const error = await createRunWorktreeSetupExecutor(
      deps,
      run,
      {}
    )(input(['kill -TERM $$'])).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(WorktreePostCreateError);
    if (!(error instanceof WorktreePostCreateError)) throw new Error('Expected setup failure');
    expect(error.failureKind).toBe('exit');
    if (error.signal) expect(error.message).toContain(error.signal);
    else expect(typeof error.exitCode).toBe('number');
  }
);

for (const scenario of [
  {
    name: 'named user without a token scrubs host and bot credentials',
    perUser: true,
    user: 'user',
    token: undefined,
    fallback: false,
    expected: '||',
  },
  {
    name: 'personal token wins over bot and host',
    perUser: true,
    user: 'user',
    token: 'personal-setup-credential',
    fallback: false,
    expected: 'personal-setup-credential|personal-setup-credential|',
  },
  {
    name: 'trusted server uses bot credentials',
    perUser: true,
    user: undefined,
    token: undefined,
    fallback: false,
    expected: 'bot-setup-credential|bot-setup-credential|host-copilot-credential',
  },
  {
    name: 'disabled per-user mode uses bot credentials',
    perUser: false,
    user: 'user',
    token: undefined,
    fallback: false,
    expected: 'bot-setup-credential|bot-setup-credential|host-copilot-credential',
  },
  {
    name: 'explicit org fallback keeps bot credentials',
    perUser: true,
    user: 'user',
    token: undefined,
    fallback: true,
    expected: 'bot-setup-credential|bot-setup-credential|host-copilot-credential',
  },
]) {
  test(`setup GitHub policy: ${scenario.name}`, async () => {
    const previous = {
      GH_TOKEN: process.env.GH_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN,
      ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: process.env.ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK,
      [GIT_CREDENTIAL_PORT_ENV]: process.env[GIT_CREDENTIAL_PORT_ENV],
    };
    Object.assign(process.env, {
      GH_TOKEN: 'host-setup-credential',
      GITHUB_TOKEN: 'host-setup-credential',
      COPILOT_GITHUB_TOKEN: 'host-copilot-credential',
      ARCHON_ALLOW_ORG_GITHUB_TOKEN_FALLBACK: String(scenario.fallback),
      // An App-mode process serves a git credential source; the bot cases put its shim on PATH.
      [GIT_CREDENTIAL_PORT_ENV]: '3090',
    });
    try {
      const credentialsDeps = {
        store: {
          ...deps.store,
          getCodebase: async () => ({
            id: 'project',
            name: 'acme/demo',
            repository_url: 'https://github.com/acme/demo',
            default_cwd: root,
            storage_key: null,
            kind: 'repo' as const,
          }),
        },
        githubApp: () => ({
          resolveInstallationToken: async () => 'bot-setup-credential',
          installCliShim: () => '/archon/bin/gh-shim',
          installCredentialHelper: () => '/archon/bin/git-credential-archon',
        }),
        isPerUserGitHubEnabled: () => scenario.perUser,
        getUserGithubToken: async () => scenario.token,
      };
      const probe = 'printf "%s|%s|%s" "$GH_TOKEN" "$GITHUB_TOKEN" "$COPILOT_GITHUB_TOKEN"';
      await createRunWorktreeSetupExecutor(
        credentialsDeps,
        { ...run, user_id: scenario.user ?? null },
        {}
      )(input([`${probe} | tee github-environment`]));
      expect(await readFile(join(root, 'github-environment'), 'utf8')).toBe(scenario.expected);
      const credentials = await import('@archon/workflows/run-credential-env');
      const environment = await credentials.resolveWorkflowGithubEnvironment(
        credentialsDeps,
        'project',
        scenario.user,
        {},
        { unselectedGitHubGit: 'refuse' }
      );
      const bash = await runSubprocess({ kind: 'host' }, resolveBashPath(), ['-c', probe], {
        cwd: root,
        timeout: 300000,
        env: environment.envVars ?? {},
        protectedEnvKeys: environment.protectedEnvKeys,
        retention: { standalone: true },
      });
      expect(bash.stdout).toBe(scenario.expected);
      for (const credential of [
        'host-setup-credential',
        'host-copilot-credential',
        'personal-setup-credential',
        'bot-setup-credential',
      ])
        expect(JSON.stringify(rows)).not.toContain(credential);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
}

test.each([false, true])(
  'managed values with arbitrary key names are redacted (failure: %s)',
  async fails => {
    const secret = 'arbitrary-managed-db-credential';
    const error = await createRunWorktreeSetupExecutor(deps, run, {
      envVars: { REGISTRY_AUTH: secret },
      protectedCredentialValues: [secret],
    })(
      input([`echo "$REGISTRY_AUTH"; echo "$REGISTRY_AUTH" >&2; ${fails ? 'exit 7' : 'true'}`])
    ).catch((error: unknown) => error);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(rows[1]?.data?.stdoutTail).toContain('[REDACTED]');
    expect(rows[1]?.data?.stderrTail).toContain('[REDACTED]');
    if (fails) {
      expect(error).toBeInstanceOf(WorktreePostCreateError);
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
    }
  }
);

test.each([false, true])(
  'standalone setup protects every managed value in application logs (failure: %s)',
  async fails => {
    const capture = captureLogLines();
    try {
      const error = await executeStandaloneWorktreeSetup(
        input([`echo "$PROJECT_VALUE"; echo "$PRECEDENCE" >&2; ${fails ? 'exit 7' : 'true'}`])
      ).catch((error: unknown) => error);
      const events = capture.lines.filter(line => line.module === 'isolation.worktree-setup');
      expect(events).toHaveLength(2);
      expect(events[1]?.stdoutTail).toContain('[REDACTED]');
      expect(events[1]?.stderrTail).toContain('[REDACTED]');
      expect(JSON.stringify(events)).not.toContain('"project"');
      if (fails) expect(String(error)).not.toContain('project');
    } finally {
      capture.restore();
    }
  }
);

/**
 * An App-mode process (it serves a credential source and holds the engine credential) whose
 * setup worktree is a managed clone, beside the operator's own askpass program, global git
 * helper and `gh`, each of which records that it was reached.
 */
async function appModeSetup({
  appMode = true,
  managedClone = appMode,
}: {
  appMode?: boolean;
  /** Archon's helper is in the checkout's config, as `installCredentialHelper` registers it. */
  managedClone?: boolean;
} = {}) {
  const keys = [
    'ARCHON_GIT_CREDENTIAL',
    GIT_CREDENTIAL_PORT_ENV,
    'GITHUB_URL',
    'GIT_ASKPASS',
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_PARAMETERS',
    'PATH',
  ];
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const marker = (name: string) => join(root, `${name}-reached`);
  await writeFile(
    join(root, 'askpass'),
    `#!/bin/sh\ntouch '${marker('askpass')}'\necho operator\n`,
    {
      mode: 0o755,
    }
  );
  await writeFile(
    join(root, 'operator.gitconfig'),
    `[credential]\n\thelper = "!f() { touch '${marker('helper')}'; echo username=operator; echo password=operator; }; f"\n`
  );
  // A script, never a copied system binary: the operator's `gh`, which the shim would run.
  await mkdir(join(root, 'operator-bin'));
  await writeFile(join(root, 'operator-bin', 'gh'), `#!/bin/sh\ntouch '${marker('gh')}'\n`, {
    mode: 0o755,
  });
  Object.assign(process.env, {
    GIT_ASKPASS: join(root, 'askpass'),
    GIT_CONFIG_GLOBAL: join(root, 'operator.gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_PARAMETERS: '',
    PATH: `${join(root, 'operator-bin')}:${process.env.PATH ?? ''}`,
  });
  delete process.env.GITHUB_URL;
  const { startGitCredentialSource } = await import('../github-auth/git-credential-source');
  const { installCredentialHelperScript } = await import(
    '../github-auth/credential-helper-install'
  );
  const { installGitHubCliShim } = await import('../github-auth/gh-shim-install');
  const { credentialHelperCommand } = await import('@archon/git/credential-helper-env');
  const { registerGitHubAppAuthProvider } = await import('../github-auth/process-app');
  const getProjectToken = mock(async () => 'ghs_engine-reach');
  // App mode is the provider the engine registered, never anything the env carries.
  registerGitHubAppAuthProvider(
    appMode ? ({ getProjectToken } as unknown as IGitHubAppAuthProvider) : null
  );
  const source = appMode
    ? startGitCredentialSource(
        { getProjectToken },
        { getWorkflowRun: async () => null, getCodebase: async () => null }
      )
    : undefined;
  // Outside App mode, a stale source port and engine credential left in the env (from a
  // launcher, or an earlier App-mode process) must not change setup's git.
  if (!appMode)
    Object.assign(process.env, {
      [GIT_CREDENTIAL_PORT_ENV]: '9',
      ARCHON_GIT_CREDENTIAL: 'engine.stale',
    });
  const helper = installCredentialHelperScript();
  expect(Bun.spawnSync(['git', 'init', '-q', root]).exitCode).toBe(0);
  if (managedClone)
    for (const [key, value] of [
      ['credential.https://github.com.helper', credentialHelperCommand(helper, 'fall-through')],
      ['credential.https://github.com.useHttpPath', 'true'],
    ])
      expect(Bun.spawnSync(['git', '-C', root, 'config', key, value]).exitCode).toBe(0);
  const appDeps = {
    ...deps,
    store: {
      ...deps.store,
      getCodebase: async () => ({
        id: 'project',
        name: 'acme/project',
        repository_url: 'https://github.com/acme/project',
        default_cwd: root,
        storage_key: null,
        kind: 'repo' as const,
      }),
    },
    githubApp: () => ({
      resolveInstallationToken: async () => 'ghs_setup-start',
      installCliShim: installGitHubCliShim,
      installCredentialHelper: installCredentialHelperScript,
    }),
  };
  return {
    appDeps,
    getProjectToken,
    helper,
    reached: async (name: string) => await Bun.file(marker(name)).exists(),
    fill: (path: string, out: string) =>
      `printf 'protocol=https\\nhost=github.com\\npath=${path}\\n\\n' | git credential fill > ${out} 2>> fill-errors || true`,
    restore: () => {
      source?.stop();
      registerGitHubAppAuthProvider(null);
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
}

/** No setup fill got a password, Archon's helper said why, and no operator credential answered. */
async function expectSetupGitRefused(
  app: Awaited<ReturnType<typeof appModeSetup>>,
  outs: string[]
) {
  for (const out of outs)
    expect(await readFile(join(root, out), 'utf8')).not.toContain('password=');
  expect(await readFile(join(root, 'fill-errors'), 'utf8')).toContain(
    'git-credential-archon: no Archon git credential'
  );
  expect(app.getProjectToken).not.toHaveBeenCalled();
  expect(await app.reached('askpass')).toBe(false);
  expect(await app.reached('helper')).toBe(false);
}

test.skipIf(process.platform === 'win32')(
  "App-mode run setup gets no authenticated git or gh and never reaches the operator's credentials",
  async () => {
    const app = await appModeSetup();
    try {
      // The host's own git reaches a repository outside any run's project.
      // Async: the source answers from this process's event loop.
      const ask = `printf 'protocol=https\\nhost=github.com\\npath=acme/outside.git\\n\\n' | '${app.helper}' get`;
      const host = Bun.spawn(['sh', '-c', ask], { env: process.env, stdout: 'pipe' });
      expect(await new Response(host.stdout).text()).toContain('password=ghs_engine-reach');
      app.getProjectToken.mockClear();

      await createRunWorktreeSetupExecutor(
        app.appDeps,
        run,
        {}
      )(
        input([
          app.fill('acme/project.git', 'own'),
          app.fill('acme/outside.git', 'outside'),
          `gh api user 2> gh-errors; echo $? > gh-status; printf %s "$GH_TOKEN" > gh-token`,
        ])
      );
      await expectSetupGitRefused(app, ['own', 'outside']);
      // The gh shim refuses instead of running the operator's gh with the App token, while a
      // hook can still read the repository-scoped token itself.
      expect((await readFile(join(root, 'gh-status'), 'utf8')).trim()).not.toBe('0');
      expect(await readFile(join(root, 'gh-errors'), 'utf8')).toContain('gh (archon shim):');
      expect(await app.reached('gh')).toBe(false);
      expect(await readFile(join(root, 'gh-token'), 'utf8')).toBe('ghs_setup-start');
    } finally {
      app.restore();
    }
  }
);

test.skipIf(process.platform === 'win32')(
  "App-mode standalone setup (a conversation's worktree) never reaches the operator's git credentials",
  async () => {
    // Project config carries an unrelated git setting in the same channel as the reset.
    fileEnv.GIT_CONFIG_PARAMETERS = "'user.name=Project Fixture'";
    const app = await appModeSetup();
    try {
      await executeStandaloneWorktreeSetup(
        input([app.fill('acme/project.git', 'own'), 'git config user.name > name'])
      );
      await expectSetupGitRefused(app, ['own']);
      expect((await readFile(join(root, 'name'), 'utf8')).trim()).toBe('Project Fixture');
    } finally {
      app.restore();
    }
  }
);

test.skipIf(process.platform === 'win32')(
  'setup outside App mode keeps the git helpers it inherits',
  async () => {
    const app = await appModeSetup({ appMode: false });
    try {
      await executeStandaloneWorktreeSetup(input([app.fill('acme/project.git', 'own')]));
      expect(await readFile(join(root, 'own'), 'utf8')).toContain('password=operator');
      expect(await app.reached('helper')).toBe(true);
      expect(await app.reached('askpass')).toBe(false);
    } finally {
      app.restore();
    }
  }
);

test.skipIf(process.platform === 'win32')(
  "setup outside App mode in a checkout still holding Archon's helper falls through to the operator's",
  async () => {
    // App mode was turned off, but the clone kept Archon's helper in its config. With no
    // global helper, the operator's askpass program is the next credential after it.
    const app = await appModeSetup({ appMode: false, managedClone: true });
    try {
      await writeFile(join(root, 'operator.gitconfig'), '');
      await executeStandaloneWorktreeSetup(input([app.fill('acme/project.git', 'own')]));
      expect(await readFile(join(root, 'own'), 'utf8')).toContain('password=operator');
      expect(await app.reached('askpass')).toBe(true);
    } finally {
      app.restore();
    }
  }
);

test.skipIf(process.platform === 'win32')(
  "App-mode run setup in a project the App cannot reach refuses git instead of reaching the operator's credentials",
  async () => {
    const app = await appModeSetup();
    try {
      for (const project of [
        { kind: 'repo' as const, repository_url: 'https://gitlab.com/acme/project' },
        // A folder project: always App-selected, but setup holds no run credential.
        { kind: 'folder' as const, repository_url: null },
      ]) {
        await writeFile(join(root, 'fill-errors'), '');
        const unreachable = {
          ...app.appDeps,
          store: {
            ...app.appDeps.store,
            getCodebase: async () => ({
              id: 'project',
              name: 'acme/project',
              default_cwd: root,
              storage_key: null,
              ...project,
            }),
          },
        };
        // Project config carries an unrelated git setting in the same channel as the reset.
        await createRunWorktreeSetupExecutor(unreachable, run, {
          envVars: { GIT_CONFIG_PARAMETERS: "'user.name=Project Fixture'" },
        })(input([app.fill('acme/project.git', 'own'), 'git config user.name > name']));
        await expectSetupGitRefused(app, ['own']);
        expect((await readFile(join(root, 'name'), 'utf8')).trim()).toBe('Project Fixture');
      }
    } finally {
      app.restore();
    }
  }
);

test.skipIf(process.platform === 'win32')(
  "a connected user's setup git uses their own token, whatever project config sets",
  async () => {
    const app = await appModeSetup();
    try {
      const connected = {
        ...app.appDeps,
        isPerUserGitHubEnabled: () => true,
        getUserGithubToken: async () => 'personal-setup-credential',
      };
      // Project config carries its own git settings in the channel the user's chain uses.
      await createRunWorktreeSetupExecutor(
        connected,
        { ...run, user_id: 'user' },
        { envVars: { GIT_CONFIG_PARAMETERS: "'user.name=Project Fixture'" } }
      )(input([app.fill('acme/project.git', 'own')]));
      expect(await readFile(join(root, 'own'), 'utf8')).toContain(
        'password=personal-setup-credential'
      );
      expect(await app.reached('helper')).toBe(false);
      expect(await app.reached('askpass')).toBe(false);
    } finally {
      app.restore();
    }
  }
);
