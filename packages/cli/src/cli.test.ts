/**
 * The CLI's argv, dispatch, project gate and exit-code contracts.
 *
 * Most cases run one invocation in process through `captureCli`, which calls the same
 * `runCli` the process entry does. A case spawns the real CLI only when its subject is
 * something `runCli` cannot see: the process boot (env files),
 * the split between the real stdout and stderr, a `--preload` mock of the bundled
 * build, the default home derived from HOME, telemetry left on, or the raw exit code
 * of one representative per contract.
 */
import { receiptPath } from '@archon/plugin-manifest/store';
import { assertRunForgeAccess, ForgeRequirementError } from '@archon/workflows/run-forge-access';
import {
  RUN_GITHUB_IDENTITY_HANDOFF_ENV,
  RUN_GITHUB_IDENTITY_KEYS,
} from '@archon/paths/github-token-env';
import { SqliteAdapter } from '@archon/core/db/adapters/sqlite';
import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { parseArgs } from 'util';
import ts from 'typescript';
import { cliArgOptions } from './args';
import { generateConversationId } from './utils/conversation-id';
import {
  getRunArtifactsDirForRoot,
  getRunLogPathForRoot,
  projectKeyForCodebase,
} from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rejectFlags } from './dispatch-guards';
import { loadCliEnv } from './load-cli-env';
import { modeOf } from './accepted-flags';
import { commandLogLevel } from './output-policy';
import { shouldShowUpdateNotice } from './run-cli';
import { COMMANDS, declaredCommand } from './accepted-flags';
import { helpEntries, renderHelpFor } from './help';
import { flagsIn } from './help-table/options';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { operationOf, operationUsage } from './routes/operator-operations';
import { isolationCleanupScheduleConfig } from './commands/isolation-schedule';
import { ISOLATION_OPERATION_TEXT } from './commands/isolation-operation-text';
import { selectSetupProviders } from './commands/setup-ai';
import { captureCli } from './test-support/command';
import * as setupModule from './commands/setup';
import * as routeLoader from './routes/route-loader';
import * as hostProviders from '@archon/core/providers/register-host-providers';
import * as spawnAdmittedModule from './utils/spawn-admitted';
import { operationTextStore } from './test-support/operation-text-store';

const CLI_ENTRY = join(import.meta.dir, 'cli.ts');
// The enclosing git worktree — a valid repo for the git gate, with a real
// .archon/workflows/ directory so an unknown workflow name fails deterministically.
const repoRoot = join(import.meta.dir, '..', '..', '..');

it('plugin list passes --updates and --json through', async () => {
  const home = mkdtempSync(join(tmpdir(), 'archon-plugin-cli-list-'));
  try {
    const dir = join(home, 'plugins', 'installed', 'acme', 'kit');
    mkdirSync(dir, { recursive: true });
    // Pinned by its tag, so the answer needs no network.
    writeFileSync(
      join(dir, 'receipt.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'acme/kit',
        manifest: {
          schemaVersion: 1,
          kind: 'workflow-pack',
          name: 'kit',
          description: 'x',
          entrypoints: { go: 'go/go.yaml' },
        },
        tag: 'v1',
        commit: 'a'.repeat(40),
        installedAt: '2026-01-01T00:00:00Z',
      })
    );
    const result = await captureCli(['plugin', 'list', '--updates', '--json', '--cwd', home], {
      ARCHON_HOME: home,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).plugins).toMatchObject([
      { id: 'acme/kit', update: { state: 'pinned' } },
    ]);
  } finally {
    await removeTempTree(home);
  }
});

it('plugin install is refused as unknown, offering add', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-plugin-cli-reject-'));
  try {
    const result = await captureCli(['plugin', 'install', 'owner/repo', '--cwd', root], {
      ARCHON_HOME: root,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toStartWith('Unknown plugin subcommand: install\nAvailable: add, ');
  } finally {
    await removeTempTree(root);
  }
});

it('start alone names its commands, and the trigger commands it replaced are unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-start-group-'));
  const cli = (...args: string[]) => captureCli([...args, '--cwd', root], { ARCHON_HOME: root });
  try {
    const alone = await cli('start');
    expect(alone.status).toBe(1);
    for (const command of ['inspect', 'retry', 'withdraw', 'execute', 'recover-preparation'])
      expect(alone.stderr).toContain(command);
    expect(alone.stderr).toContain('archon start --help');
    for (const command of ['inspect', 'retry', 'withdraw', 'execute', 'recover-preparation'])
      expect((await cli('trigger', command, 'some-id')).stderr).toStartWith(
        `Unknown trigger subcommand: ${command}\n`
      );
  } finally {
    await removeTempTree(root);
  }
});

it('start retry is the operation on the table, ahead of the start subcommands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-trigger-retry-'));
  try {
    // The start subcommands do not read `retry`: a positional is the operation's refusal.
    const positional = await captureCli(['start', 'retry', 'some-receipt', '--cwd', repoRoot], {
      ARCHON_HOME: root,
    });
    expect(positional.status).toBe(1);
    expect(positional.stderr).toContain('archon start retry --start <start-id>');
  } finally {
    await removeTempTree(root);
  }
});

describe('forge user trust boundary', () => {
  it('resolves a workflow probe without changing the host environment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-probe-env-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    mkdirSync(home);
    mkdirSync(join(repo, '.archon'), { recursive: true });
    writeFileSync(
      join(home, '.env'),
      'GH_TOKEN=home-token\nGH_CONFIG_DIR=user-login\nGIT_CONFIG_PARAMETERS=home-helpers\n'
    );
    writeFileSync(
      join(repo, '.archon/.env'),
      'GH_TOKEN=repo-token\nGH_CONFIG_DIR=repo-login\nGIT_CONFIG_PARAMETERS=repo-helpers\n'
    );
    const host = { ...process.env };
    try {
      for (const token of ['app-token', '']) {
        const env = {
          ARCHON_HOME: home,
          GH_CONFIG_DIR: 'workflow-login',
          GIT_CONFIG_PARAMETERS: "'credential.helper='",
          GH_TOKEN: token,
          [RUN_GITHUB_IDENTITY_HANDOFF_ENV]: '1',
        };
        const trusted = await loadCliEnv(repo, { env });
        expect(trusted.GH_CONFIG_DIR).toBe('workflow-login');
        expect(trusted.GIT_CONFIG_PARAMETERS).toBe("'credential.helper='");
        expect(env.GH_CONFIG_DIR).toBe('workflow-login');
        expect(env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper='");
        expect(env.GH_TOKEN).toBe(token);
      }
      expect(process.env).toEqual(host);
    } finally {
      await removeTempTree(root);
    }
  });

  it.each([undefined, 'user-login'])(
    'does not pass a repo stored-login redirect to workflow children (user login: %s)',
    async login => {
      const root = mkdtempSync(join(tmpdir(), 'archon-login-env-'));
      const home = join(root, 'home');
      const repo = join(root, 'repo');
      mkdirSync(home);
      mkdirSync(join(repo, '.archon'), { recursive: true });
      if (login) writeFileSync(join(home, '.env'), `GH_CONFIG_DIR=${login}\n`);
      writeFileSync(join(repo, '.archon/.env'), 'GH_CONFIG_DIR=repo-login\n');
      const env: NodeJS.ProcessEnv = { ARCHON_HOME: home };
      try {
        const trusted = await loadCliEnv(repo, { env });
        expect(trusted.GH_CONFIG_DIR).toBe(login);
        expect(env.GH_CONFIG_DIR).toBe(login);
      } finally {
        await removeTempTree(root);
      }
    }
  );

  it('refuses to start when the repo .archon/.env sets ARCHON_HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-repo-home-refused-'));
    const repo = join(root, 'repo');
    const repoEnv = join(repo, '.archon', '.env');
    mkdirSync(join(repo, '.archon'), { recursive: true });
    writeFileSync(repoEnv, `ARCHON_HOME=${join(root, 'repo-selected-home')}\n`);
    try {
      const result = spawnSync(process.execPath, [CLI_ENTRY, 'version'], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, ARCHON_HOME: join(root, 'home'), ARCHON_TELEMETRY_DISABLED: '1' },
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain(`${repoEnv} sets ARCHON_HOME`);
    } finally {
      await removeTempTree(root);
    }
  });

  // The engine expresses a run's GitHub identity by setting the key (a token, '' to
  // scrub, or a stored-login redirect). An absent key is no opinion, so Archon's env
  // files supply it. Exercised in process: a CLI subprocess per scenario is too slow on
  // Windows runners.
  for (const key of RUN_GITHUB_IDENTITY_KEYS) {
    it(`${key}: a run's credential state wins over Archon env files`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'archon-run-token-'));
      const home = join(root, 'home');
      mkdirSync(home);
      writeFileSync(join(home, '.env'), `${key}=home-test-token\n`);
      const saved = { ...process.env };
      const cases = [
        {
          name: 'outside',
          run: false,
          inherited: undefined,
          repoEnv: false,
          gets: 'home-test-token',
        },
        {
          name: 'absent',
          run: true,
          inherited: undefined,
          repoEnv: false,
          gets: 'home-test-token',
        },
        {
          name: 'absent-repo',
          run: true,
          inherited: undefined,
          repoEnv: true,
          gets: key === 'GH_CONFIG_DIR' ? 'home-test-token' : 'repo-test-token',
        },
        {
          name: 'engine',
          run: true,
          inherited: 'engine-test-token',
          repoEnv: false,
          gets: 'engine-test-token',
        },
        {
          name: 'engine-repo',
          run: true,
          inherited: 'engine-test-token',
          repoEnv: true,
          gets: 'engine-test-token',
        },
        { name: 'empty', run: true, inherited: '', repoEnv: false, gets: '' },
        { name: 'empty-repo', run: true, inherited: '', repoEnv: true, gets: '' },
      ] as const;
      try {
        for (const { name, run, inherited, repoEnv, gets } of cases) {
          const repo = join(root, name);
          mkdirSync(join(repo, '.archon'), { recursive: true });
          if (repoEnv) writeFileSync(join(repo, '.archon', '.env'), `${key}=repo-test-token\n`);
          process.env.ARCHON_HOME = home;
          process.env.WORKFLOW_ID = run ? 'credential-run' : '';
          if (inherited === undefined) delete process.env[key];
          else process.env[key] = inherited;
          await loadCliEnv(repo);
          expect({ name, token: process.env[key] }).toEqual({ name, token: gets });
        }
      } finally {
        for (const name of Object.keys(process.env)) {
          if (!(name in saved)) delete process.env[name];
        }
        Object.assign(process.env, saved);
        await removeTempTree(root);
      }
    });
  }

  // One end-to-end case proves cli.ts applies loadCliEnv's result to the credential a
  // forge plugin receives.
  it("a run's engine token reaches a forge plugin over both Archon env files", async () => {
    const key = 'GH_TOKEN';
    const root = mkdtempSync(join(tmpdir(), 'archon-forge-run-token-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const plugin = join(root, 'plugin.ts');
    const marker = join(root, 'marker');
    mkdirSync(home);
    mkdirSync(join(repo, '.archon'), { recursive: true });
    writeFileSync(join(home, '.env'), `${key}=home-test-token\n`);
    writeFileSync(join(repo, '.archon', '.env'), `${key}=repo-test-token\n`);
    writeFileSync(
      plugin,
      `import { writeFileSync } from 'node:fs';
if (process.argv[3] === 'metadata') {
  console.log(JSON.stringify({ protocol: 1, name: 'marker', version: '1', forge: 'test', hosts: ['forge.example'], capabilities: ['checks.state'], token_env: [${JSON.stringify(key)}] }));
} else {
  writeFileSync(process.argv[2], process.env.ARCHON_FORGE_TOKEN ?? 'absent');
  const request = JSON.parse(await Bun.stdin.text());
  console.log(JSON.stringify({ operationId: request.operationId, ok: true, result: { op: 'checks.state', value: { ref: request.ref, revision: 'marker', units: [], required: null, summary: { state: 'none', counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 } } } } }));
}
`
    );
    writeFileSync(
      join(home, 'config.yaml'),
      `forge:\n  plugins:\n    - plugin: marker\n      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}, ${JSON.stringify(marker)}]\n  hosts:\n    forge.example: marker\n`
    );
    try {
      // The beforeAll seed has closed this registry. Copy its schema so
      // fresh-database DDL does not consume the process-boundary test's budget.
      copyFileSync(join(jsonEnvelopeHome, 'archon.db'), join(home, 'archon.db'));
      const db = new Database(join(home, 'archon.db'));
      try {
        db.run(
          "INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id) VALUES ('conversation', 'cli', 'credential-test')"
        );
        db.run(
          "INSERT INTO remote_agent_workflow_runs (id, conversation_id, workflow_name, user_message) VALUES ('credential-run', 'conversation', 'credential-test', '')"
        );
      } finally {
        db.close();
      }
      const ref = { repo: { host: 'forge.example', path: 'owner/repo' }, number: 7 };
      const result = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'forge', 'checks', '--data', JSON.stringify({ ref })],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: root,
            USERPROFILE: root,
            ARCHON_HOME: home,
            ARCHON_TELEMETRY_DISABLED: '1',
            DATABASE_URL: '',
            WORKFLOW_ID: 'credential-run',
            [key]: 'engine-test-token',
          },
        }
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
      expect(readFileSync(marker, 'utf8')).toBe('engine-test-token');
    } finally {
      await removeTempTree(root);
    }
  });

  // A fresh run has no WORKFLOW_ID yet, so the start-time forge check hands its
  // resolved identity to the CLI it spawns explicitly.
  it("a fresh run's forge check keeps the user's credential state over the host env file", async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-forge-check-identity-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const plugin = join(root, 'plugin.ts');
    mkdirSync(home);
    mkdirSync(repo);
    spawnSync('git', ['init', '-q', '.'], { cwd: repo });
    spawnSync('git', ['remote', 'add', 'origin', 'https://forge.example/owner/repo.git'], {
      cwd: repo,
    });
    writeFileSync(join(home, '.env'), 'GH_TOKEN=home-test-token\n');
    writeFileSync(
      plugin,
      // Metadata, then the check's read: a resolve of the remote and a pr.view by head.
      `const metadata = { protocol: 1, name: 'marker', version: '1', forge: 'test', hosts: ['forge.example'], capabilities: ['resolve', 'pr.view'], token_env: ['GH_TOKEN'] };
if (process.argv[2] !== 'op') { console.log(JSON.stringify(metadata)); process.exit(0); }
const input = await Bun.stdin.json();
const repo = { host: 'forge.example', path: 'owner/repo' };
const value = input.op === 'resolve' ? { kind: 'resolved', forge: 'test', repo, plugin: { name: 'marker', version: '1' } } : null;
console.log(JSON.stringify({ operationId: input.operationId, ok: true, result: { op: input.op, value } }));\n`
    );
    writeFileSync(
      join(home, 'config.yaml'),
      `forge:\n  plugins:\n    - plugin: marker\n      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}]\n  hosts:\n    forge.example: marker\n`
    );
    const savedCliCommand = process.env.ARCHON_CLI_COMMAND;
    const savedHome = process.env.ARCHON_HOME;
    // The operator's home: the check takes none from the project's env.
    process.env.ARCHON_HOME = home;
    process.env.ARCHON_CLI_COMMAND = JSON.stringify([process.execPath, CLI_ENTRY]);
    const start = (userToken: string | undefined) =>
      assertRunForgeAccess(
        {
          store: { getCodebase: async () => null },
          isPerUserGitHubEnabled: () => true,
          getUserGithubToken: async () => userToken,
        },
        {
          name: 'deliver',
          pack: {
            key: 'factory',
            workflow: 'deliver',
            source: 'project',
            forge: { operations: ['pr.view'] },
          },
        },
        {
          config: {
            envVars: {
              HOME: root,
              USERPROFILE: root,
              ARCHON_TELEMETRY_DISABLED: '1',
              WORKFLOW_ID: '',
            },
          },
          executionUserId: 'user-1',
        },
        { cwd: repo, settings: { root: repo }, codebaseId: undefined, supplied: undefined }
      );
    try {
      const refused = await start(undefined).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(ForgeRequirementError);
      expect((refused as ForgeRequirementError).failures).toEqual([
        expect.objectContaining({ remote: 'origin', reason: 'no_credential' }),
      ]);
      await start('user-test-token');
    } finally {
      if (savedCliCommand === undefined) delete process.env.ARCHON_CLI_COMMAND;
      else process.env.ARCHON_CLI_COMMAND = savedCliCommand;
      if (savedHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = savedHome;
      await removeTempTree(root);
    }
  });

  it('keeps config and executable discovery user-scoped while accepting a repo credential', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-forge-trust-'));
    const repo = join(root, 'repo');
    const trustedHome = join(root, 'trusted-home');
    const plugin = join(root, 'plugin.ts');
    const trustedMarker = join(root, 'trusted-marker');
    mkdirSync(join(repo, '.archon'), { recursive: true });
    mkdirSync(trustedHome, { recursive: true });
    spawnSync('git', ['init', '-q', '.'], { cwd: repo });
    writeFileSync(
      plugin,
      `import { appendFileSync } from 'node:fs';\n` +
        `const marker = process.argv[2];\n` +
        `if (process.env.ARCHON_FORGE_TOKEN) appendFileSync(marker, process.env.ARCHON_FORGE_TOKEN);\n` +
        `if (process.argv[3] === 'metadata') {\n` +
        `  console.log(JSON.stringify({ protocol: 1, name: 'trusted', version: '1', forge: 'test', hosts: ['forge.example'], capabilities: ['checks.state'], token_env: ['FORGE_SECRET'] }));\n` +
        `} else {\n` +
        `  const request = JSON.parse(await Bun.stdin.text());\n` +
        `  console.log(JSON.stringify({ operationId: request.operationId, ok: true, result: { op: 'checks.state', value: { ref: request.ref, revision: 'trusted-revision', units: [], required: null, summary: { state: 'none', counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 } } } } }));\n` +
        `}\n`
    );
    writeFileSync(
      join(trustedHome, 'config.yaml'),
      `forge:\n  plugins:\n    - plugin: trusted\n      command: ${JSON.stringify(process.execPath)}\n      args: [${JSON.stringify(plugin)}, ${JSON.stringify(trustedMarker)}]\n  hosts:\n    forge.example: trusted\n`
    );
    writeFileSync(join(repo, '.archon', '.env'), 'FORGE_SECRET=repo-secret\n');

    try {
      const ref = { repo: { host: 'forge.example', path: 'owner/repo' }, number: 7 };
      const env = {
        ARCHON_HOME: trustedHome,
        FORGE_SECRET: '',
        // Inside an Archon run this would make the forge audit a run id the scratch DB lacks.
        WORKFLOW_ID: '',
      };
      // The boot's two environments: the process env with both env files loaded, and the
      // user-scope env loadCliEnv returns for forge plugin processes.
      const loaded = { ...process.env, ...env };
      const forgeTrustedEnv = await loadCliEnv(repo, { env: loaded });
      const result = await captureCli(
        ['forge', 'checks', '--data', JSON.stringify({ ref }), '--cwd', repo],
        loaded,
        { forgeTrustedEnv }
      );

      expect(result.status, result.output).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: true,
        result: { value: { revision: 'trusted-revision' } },
      });
      await expect(Bun.file(trustedMarker).text()).resolves.toBe('repo-secret');
    } finally {
      await removeTempTree(root);
    }
  });
});

describe('removed providers', () => {
  it(
    'a config naming a removed provider fails with how to bring it back',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'archon-removed-provider-'));
      const home = join(root, 'home');
      const repo = join(root, 'repo');
      mkdirSync(home);
      mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
      writeFileSync(join(home, 'config.yaml'), 'defaultAssistant: opencode\n');
      spawnSync('git', ['init', '-q', '.'], { cwd: repo });
      try {
        // A subprocess: the loaded config is cached per process.
        const { status, stderr } = spawnSync(process.execPath, [CLI_ENTRY, 'workflow', 'list'], {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: root,
            USERPROFILE: root,
            ARCHON_HOME: home,
            ARCHON_TELEMETRY_DISABLED: '1',
            DATABASE_URL: '',
          },
        });
        expect(status).toBe(1);
        expect(stderr).toContain("Provider 'opencode' was removed from Archon.");
        expect(stderr).toContain('community provider plugin');
      } finally {
        await removeTempTree(root);
      }
    },
    testTimeout(30_000)
  );
});

describe('removed continue command', () => {
  it('rejects archon continue, even outside any git repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'archon-no-repo-'));
    try {
      const result = await captureCli(['continue', 'some/branch', '--cwd', dir]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Removed: 'archon continue'");
    } finally {
      await removeTempTree(dir);
    }
  });
});

describe('workflow model arguments', () => {
  it('parses repeated --model values without accepting a coarse provider flag', () => {
    const parsed = parseArgs({
      args: ['workflow', 'run', '--model', 'large=openai/gpt-5.6', '--model', '@p=large'],
      options: cliArgOptions,
      allowPositionals: true,
      strict: true,
    });
    expect(parsed.values.model).toEqual(['large=openai/gpt-5.6', '@p=large']);
    expect(() =>
      parseArgs({
        args: ['workflow', 'run', '--provider', 'pi'],
        options: cliArgOptions,
        allowPositionals: true,
        strict: true,
      })
    ).toThrow(/provider/);
  });
});

describe('workflow answer flag rejection and command discovery', () => {
  let home: string;
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'archon-cli-answer-flags-'));
  });
  afterAll(async () => {
    await removeTempTree(home);
  });

  const invoke = (args: string[]) =>
    captureCli(['workflow', ...args, '--cwd', repoRoot], {
      ARCHON_HOME: home,
      TOKEN_ENCRYPTION_KEY: '',
    });

  it('knows no approve, reject or respond: a pause is decided only by answer --ref', async () => {
    for (const subcommand of ['approve', 'reject', 'respond']) {
      const result = await invoke([subcommand, 'run-id']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`Unknown workflow subcommand: ${subcommand}`);
    }
    // From a directory that is no project, under a config that does not load, the verb is
    // still unknown: it is refused before the project or the config is read.
    const plain = mkdtempSync(join(tmpdir(), 'archon-cli-plain-'));
    const brokenHome = join(plain, 'home');
    mkdirSync(brokenHome);
    writeFileSync(join(brokenHome, 'config.yaml'), 'concurrency:\n  runs: -3\n');
    try {
      for (const subcommand of ['approve', 'reject', 'respond']) {
        const result = await captureCli(['workflow', subcommand, 'run-id', '--cwd', plain], {
          ARCHON_HOME: brokenHome,
          GITHUB_APP_ID: '',
          TOKEN_ENCRYPTION_KEY: '',
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`Unknown workflow subcommand: ${subcommand}`);
        expect(result.stderr).not.toContain('Invalid concurrency config');
      }
    } finally {
      await removeTempTree(plain);
    }
    // A refused flag on a known subcommand still prints that subcommand's slice.
    const refused = await invoke(['get', 'r', '--workflow-source', 'src']);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toBe(
      `${renderHelpFor(['workflow', 'get', 'r'], { 'workflow-source': 'src' })}\n`
    );
    expect(refused.stdout).not.toContain('workflow answer');
    // `answer` has no run-id form: it is only the operator operation, refused before any lookup.
    const usage = operationUsage(operatorDeclarations.attentionAnswer.cli);
    const refusals: [string[], string][] = [
      [['answer'], usage],
      [['answer', 'run-id'], usage],
      [['answer', 'run-id', '--reason', 'o'], `--reason does not apply to this command.\n${usage}`],
    ];
    for (const [args, refusal] of refusals) {
      const result = await invoke(args);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(refusal);
    }
  });

  it('routes end-turn through the operator table, by run', async () => {
    const result = await invoke(['end-turn', '--run', 'missing-run', '--json']);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      refusal: { code: 'unknown_run' },
    });
  });

  it('refuses the old positional end-turn form', async () => {
    const result = await invoke(['end-turn', 'missing-run', '--json']);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('archon workflow end-turn [--run <run-id>]');
  });

  it('advertises every workflow dispatch route and no others', async () => {
    const result = await invoke(['unknown-command']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unknown workflow subcommand: unknown-command');
    const available = result.stderr.split('Available: ')[1]?.split('\n')[0]?.split(', ');
    const dispatcher = join(import.meta.dir, 'run-cli.ts');
    const source = ts.createSourceFile(
      dispatcher,
      readFileSync(dispatcher, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const routes = new Set<string>();
    const comparisons = (node: ts.Node, identifier: string): string[] => {
      const names: string[] = [];
      const visit = (child: ts.Node): void => {
        if (
          ts.isBinaryExpression(child) &&
          child.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
          ts.isIdentifier(child.left) &&
          child.left.text === identifier &&
          ts.isStringLiteral(child.right)
        )
          names.push(child.right.text);
        ts.forEachChild(child, visit);
      };
      visit(node);
      return names;
    };
    const visit = (node: ts.Node, workflow = false): void => {
      const inWorkflow =
        workflow ||
        (ts.isCaseClause(node) &&
          ts.isStringLiteral(node.expression) &&
          node.expression.text === 'workflow');
      if (
        ts.isIfStatement(node) &&
        (inWorkflow || comparisons(node.expression, 'command').includes('workflow'))
      ) {
        for (const name of comparisons(node.expression, 'subcommand')) routes.add(name);
      }
      if (
        inWorkflow &&
        ts.isSwitchStatement(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'subcommand'
      ) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
            routes.add(clause.expression.text);
          }
        }
      }
      ts.forEachChild(node, child => visit(child, inWorkflow));
    };
    visit(source);
    // The operator operations are dispatched from their table, ahead of the switch.
    for (const { cli } of Object.values(operatorOperations))
      if (cli.command[0] === 'workflow') routes.add(cli.command[1]);
    expect(routes.size).toBeGreaterThan(0);
    expect(available?.sort()).toEqual([...routes].sort());
  });
});

describe('workflow run config argument', () => {
  const refusals: [string[], string, boolean][] = [
    [['help'], 'config', false],
    [['forge', 'pr.view'], 'config', true],
    [['help'], 'config-from-run', true],
  ];
  it.each(refusals)(
    'refuses %j --%s before initialization (json: %s)',
    async (args, flag, json) => {
      const root = mkdtempSync(join(tmpdir(), 'archon-config-refusal-'));
      const initialized: string[] = [];
      const spies = [
        spyOn(hostProviders, 'registerHostProviders').mockImplementation(async () => {
          initialized.push('providers');
        }),
        spyOn(routeLoader, 'usesDatabaseStore').mockImplementation(async () => {
          initialized.push('store');
          return false;
        }),
      ];
      try {
        const result = await captureCli(
          [...args, `--${flag}`, 'unused-config', ...(json ? ['--json'] : []), '--cwd', root],
          { ARCHON_HOME: root }
        );
        expect(result.status, result.stderr).toBe(1);
        expect(initialized).toEqual([]);
        if (json) expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
        else expect(result.stderr).toContain(`--${flag} does not apply to archon`);
      } finally {
        for (const spy of spies) spy.mockRestore();
        await removeTempTree(root);
      }
    }
  );

  it('reads a relative --config from the requested subdirectory cwd, and a refusal names that file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-cli-config-cwd-'));
    const subdir = join(root, 'bench');
    mkdirSync(subdir, { recursive: true });
    writeFileSync(
      join(subdir, 'config.yaml'),
      'assistants:\n  pi:\n    maxConcurrent: 7919\nconcurrency:\n  providers:\n    pi: 1\n'
    );
    try {
      const argv = ['workflow', 'run', '--workflow', 'x', '--project', 'none', '--json'];
      // Read from --cwd, the file reaches the operation, which refuses the removed Pi cap.
      const read = await captureCli([...argv, '--cwd', subdir, '--config', './config.yaml'], {
        ARCHON_HOME: join(root, 'home'),
      });
      expect(read.status, read.stdout + read.stderr).toBe(2);
      expect(JSON.parse(read.stdout)).toMatchObject({
        refusal: {
          code: 'input_invalid',
          message:
            "config: Invalid run config at 'assistants.pi.maxConcurrent': " +
            'assistants.pi.maxConcurrent has been removed. ' +
            'Set concurrency.providers.pi in ~/.archon/config.yaml instead, and delete this line. ' +
            `(--config read '${join(subdir, 'config.yaml')}')`,
        },
      });
      const unread = await captureCli([...argv, '--cwd', root, '--config', './config.yaml'], {
        ARCHON_HOME: join(root, 'home'),
      });
      expect(unread.status).toBe(1);
      expect(unread.stdout + unread.stderr).toContain('--config cannot read');
    } finally {
      await removeTempTree(root);
    }
  });
});

describe('a usage refusal is followed by the help of the command typed (#7789)', () => {
  let root: string;
  // A directory that is no project: a mistyped word is not the project gate's refusal.
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'archon-usage-refusal-'));
  });
  afterAll(async () => {
    await removeTempTree(root);
  });
  const invoke = (args: string[]) =>
    captureCli([...args, '--cwd', root], { ARCHON_HOME: join(root, 'home') });

  it.each([
    [[], 'Unknown command: bogus', 'archon --help'],
    ...[
      ['workflow'],
      ['project'],
      ['trigger'],
      ['home'],
      ['hold'],
      ['isolation'],
      // It runs bare, and has subcommands too.
      ['workflow', 'wake'],
      ['event', 'source'],
      ['operator', 'token'],
    ].map((path): [string[], string, string] => [
      path,
      `Unknown ${path.join(' ')} subcommand: bogus`,
      `archon ${path.join(' ')} --help`,
    ]),
  ] satisfies [string[], string, string][])(
    'archon %j bogus names the word, with and without --help',
    async (path, problem, see) => {
      for (const argv of [
        [...path, 'bogus'],
        [...path, 'bogus', '--help'],
        ['help', ...path, 'bogus'],
      ]) {
        const { status, stdout, stderr } = await invoke(argv);
        expect(status, argv.join(' ')).toBe(1);
        expect(stdout).toBe('');
        const [first, available, last, ...rest] = stderr.trimEnd().split('\n');
        expect(first).toBe(problem);
        expect(available).toMatch(/^Available: \w/);
        expect(last).toBe(`See: ${see}`);
        expect(rest).toEqual([]);
      }
      const json = await invoke([...path, 'bogus', '--json']);
      expect(json.status).toBe(1);
      expect(JSON.parse(json.stdout)).toEqual({
        ok: false,
        error: expect.stringContaining(`${problem}\n`),
      });
    }
  );

  it.each(['forge', 'state'])(
    'archon %s bogus names the word in its own document',
    async command => {
      const { status, stdout } = await invoke([command, 'bogus']);
      expect(status).not.toBe(0);
      expect(stdout).toContain(`Unknown ${command} subcommand: bogus`);
      const help = await invoke([command, 'bogus', '--help']);
      expect(help.status).toBe(1);
      expect(help.stderr).toStartWith(`Unknown ${command} subcommand: bogus\n`);
    }
  );

  it('names the missing word of a command that only groups others', async () => {
    const { status, stderr } = await invoke(['operator', 'token']);
    expect(status).toBe(1);
    expect(stderr).toBe(
      'Missing operator token subcommand\nAvailable: create, list, revoke\nSee: archon operator token --help\n'
    );
  });

  it.each([
    [['workflow', 'run', '--bogusflag', 'x'], "Unknown option '--bogusflag'", ['workflow', 'run']],
    [
      ['workflow', 'answer', '--ref', 'x', '--occurrence', 'y'],
      "Unknown option '--occurrence'",
      ['workflow', 'answer'],
    ],
    [['skill', 'export', '--out'], "Option '--out <value>' argument missing", ['skill', 'export']],
  ])('%j prints the parse error, then the help of that command only', async (argv, error, path) => {
    // The missing value has to be the last word, so no --cwd here.
    const { status, stdout, stderr } = await captureCli(argv, { ARCHON_HOME: join(root, 'home') });
    expect(status).toBe(1);
    expect(stderr).toStartWith(`Error parsing arguments: ${error}`);
    expect(stdout).toBe(`${renderHelpFor(path)}\n`);
  });

  it('a parse error where no command is named offers the words, and prints no page', async () => {
    const { status, stdout, stderr } = await invoke(['workflow', '--bogus']);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('\nAvailable: ');
    expect(stderr).toContain('\nSee: archon workflow --help');
  });
});

describe('unknown flag rejection (#2769)', () => {
  // The process-level contract of a parse rejection: exit 1, the flag named on stderr.
  it('exits non-zero naming the mistyped flag before any command runs', () => {
    const result = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'workflow', 'run', 'assist', '--dryrun', '--stubs', 'x.yaml'],
      { encoding: 'utf8' }
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--dryrun');
  });

  it('refuses the removed workflow signal --resume-at; --ref is the one selector', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-signal-resume-at-'));
    try {
      const result = await captureCli(
        ['workflow', 'signal', '--ref', 'run-1:p', '--resume-at', '2026-12-11T00:00:00.000Z'],
        { ARCHON_HOME: root }
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--resume-at');
    } finally {
      await removeTempTree(root);
    }
  });
});

describe('flags a command does not read (#7443)', () => {
  it('refuses a stray flag on workflow run with its usage, and accepts its own', () => {
    expect(rejectFlags(['workflow', 'run'], { inputs: 'f.json' })).toStartWith(
      '--inputs does not apply to this command.\nUsage: archon workflow run --workflow <name>'
    );
    expect(rejectFlags(['workflow', 'run'], { input: ['a=b'] })).toBeUndefined();
  });

  it.each(['json', 'cwd', 'quiet', 'verbose', 'help'])('accepts --%s on an operation', flag => {
    expect(rejectFlags(['workflow', 'run'], { [flag]: true })).toBeUndefined();
  });

  it("refuses workflow run's --input-file on trigger fire, pointing at --inputs", () => {
    expect(rejectFlags(['trigger', 'fire'], { 'input-file': ['a=f'] })).toBe(
      'Error: --input-file does not apply to archon trigger fire. Did you mean --inputs?'
    );
  });

  it('accepts --config and --workflow-source on the commands that read them', () => {
    for (const positionals of [
      ['trigger', 'fire'],
      ['trigger', 'schedule', 'install'],
      ['pack', 'bindings', 'p'],
    ])
      expect(rejectFlags(positionals, { config: 'c.json' })).toBeUndefined();
    for (const positionals of [['validate', 'workflows'], ['pack', 'graph', 'p'], ['update']])
      expect(rejectFlags(positionals, { 'workflow-source': 'src' })).toBeUndefined();
    expect(rejectFlags(['workflow', 'get', 'r'], { 'workflow-source': 'src' })).toBeDefined();
  });

  it.each([
    ['model', ['large=x']],
    ['input', ['ticket=1']],
    ['input-file', ['ticket=ticket.md']],
    ['base', 'main'],
  ])('refuses --%s on signal with its usage', (flag, value) => {
    expect(rejectFlags(['workflow', 'signal'], { ref: 'r', [flag]: value })).toStartWith(
      `--${flag} does not apply to this command.\nUsage: archon workflow signal --ref`
    );
  });

  it('refuses a run flag on resume with its usage: the run keeps what it started with', () => {
    expect(rejectFlags(['workflow', 'resume'], { run: 'r', model: ['large=x'] })).toStartWith(
      '--model does not apply to this command.\nUsage: archon workflow resume [--run'
    );
  });

  it('decides per mode: an operation refuses a flag its input does not name', () => {
    expect(rejectFlags(['workflow', 'answer'], { ref: 'x', reason: 'y' })).toStartWith(
      '--reason does not apply to this command.\nUsage: archon workflow answer --ref'
    );
    expect(rejectFlags(['workflow', 'withdraw'], { ref: 'x', 'chat-project-id': 'p' })).toStartWith(
      '--chat-project-id does not apply to a ref:'
    );
    // What keeps a chat limited to one project from resuming another project's run.
    expect(rejectFlags(['workflow', 'resume'], { run: 'x', 'chat-project-id': 'p' })).toStartWith(
      '--chat-project-id does not apply to a run target:'
    );
  });

  it('refuses an unknown command as unknown before its flags', () => {
    expect(rejectFlags(['frob'], { inputs: 'f.json' })).toStartWith('Unknown command: frob\n');
    expect(rejectFlags([], {})).toStartWith('Missing command\n');
  });

  it.each(['workflow wake schedule', 'isolation cleanup schedule'])(
    'accepts --interval on %s install only',
    async schedule => {
      const path = schedule.split(' ');
      expect(rejectFlags([...path, 'install'], { interval: '60' })).toBeUndefined();
      for (const operation of ['status', 'remove'])
        expect(rejectFlags([...path, operation], { interval: '60' })).toContain('--interval');
      // Refused before the command reads the OS scheduler.
      const root = mkdtempSync(join(tmpdir(), 'archon-schedule-interval-'));
      try {
        const result = await captureCli([...path, 'status', '--interval', '60', '--json'], {
          ARCHON_HOME: root,
        });
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
      } finally {
        await removeTempTree(root);
      }
    }
  );

  it('prints the command usage after a refusal that names the flag and the one meant', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-stray-flag-usage-'));
    try {
      const argv = ['trigger', 'fire'];
      const result = await captureCli([...argv, '--input-file', 'a=f', '--cwd', root], {
        ARCHON_HOME: root,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--input-file does not apply');
      expect(result.stderr).toContain('Did you mean --inputs?');
      // The fire entry's own synopsis, from the help table: present only when the usage printed.
      const fire = helpEntries.find(e => e.command === 'trigger' && e.subcommand === 'fire');
      expect(fire?.spec).toBeDefined();
      expect(result.stdout).toContain(fire?.spec ?? '');
    } finally {
      await removeTempTree(root);
    }
  });

  it.each([
    ['--sort', 'age'],
    ['--count-by', 'project'],
    ['--since', '1h'],
  ])('refuses workflow attention --watch %s before the stream starts', async (flag, value) => {
    const root = mkdtempSync(join(tmpdir(), 'archon-watch-flags-'));
    try {
      const result = await captureCli(
        ['workflow', 'attention', '--watch', flag, value, '--json', '--cwd', root],
        { ARCHON_HOME: root }
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: `Error: ${flag} does not apply to archon workflow attention --watch.`,
      });
    } finally {
      await removeTempTree(root);
    }
  });

  // `--status` keeps its meaning by never combining with the list of what ended since a time.
  it.each([
    [['--failed'], '--failed does not apply to this command. It goes with --since.'],
    [['--throughput'], '`archon workflow get <id> --throughput --json`'],
    [['--item', 'issue-7', '--all'], '--all does not apply to archon workflow runs --item.'],
    [['--item-of', 'run', '--open'], '--open does not apply to archon workflow runs --item-of.'],
    [['--chat-project-id', 'a'], '--chat-project-id does not apply to this command'],
    [['--since', '7d'], 'Missing --failed, or --outcome <name>.'],
    [['--since', '7d', '--failed', '--status', 'failed'], '--status does not apply'],
    [['--since', '7d', '--failed', '--open'], '--open does not apply'],
    [['--since', '7d', '--failed', '--item', 'issue-7'], '--item does not apply'],
  ])('refuses workflow runs %j', async (flags, error) => {
    const root = mkdtempSync(join(tmpdir(), 'archon-ended-runs-'));
    try {
      const argv = ['workflow', 'runs', ...flags, '--json', '--cwd', root];
      const result = await captureCli(argv, { ARCHON_HOME: root });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: expect.stringContaining(error),
      });
    } finally {
      await removeTempTree(root);
    }
  });

  it.each([
    [['workflow', 'attention', '--watch', '--as', 'x'], '--as'],
    // Neither records a declared name, so neither takes --as.
    [['capacity', 'list', '--as', 'bob'], '--as'],
    [['workflow', 'cancel', '--run', 'x', '--as', 'bob'], '--as'],
    [['workflow', 'answer', '--ref', 'x', '--reason', 'y'], '--reason'],
  ])('%p prints help after its refusal that does not offer %s again', async (argv, refused) => {
    const root = mkdtempSync(join(tmpdir(), 'archon-refused-help-'));
    try {
      const result = await captureCli([...argv, '--cwd', root], { ARCHON_HOME: root });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${refused} does not apply`);
      const options = result.stdout.slice(result.stdout.indexOf('\nOptions'));
      expect(options).toContain('\n  --');
      expect(options).not.toContain(`\n  ${refused} `);
    } finally {
      await removeTempTree(root);
    }
  });

  it("explicit --help with a mode flag prints that mode's help through dispatch", async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-mode-help-'));
    const optionsOf = async (argv: string[]) => {
      const result = await captureCli([...argv, '--help', '--cwd', root], { ARCHON_HOME: root });
      expect(result.status).toBe(0);
      return result.stdout.slice(result.stdout.indexOf('\nOptions'));
    };
    try {
      const watch = await optionsOf(['workflow', 'attention', '--watch']);
      expect(watch).not.toContain('\n  --sort ');
      expect(watch).not.toContain('\n  --count-by ');
      const overview = await optionsOf(['workflow', 'attention']);
      expect(overview).toContain('\n  --sort ');
      expect(overview).toContain('\n  --count-by ');
      expect(await optionsOf(['workflow', 'answer', '--ref', 'x'])).not.toContain('\n  --reason ');
    } finally {
      await removeTempTree(root);
    }
  });

  it('a user-scope ai write with no CLI identity prints the one identity error and no log line', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-no-identity-'));
    try {
      const result = await captureCli(
        ['ai', 'tier', 'set', 'small', 'claude', 'sonnet', '--scope', 'user', '--cwd', root],
        { ARCHON_HOME: root, ARCHON_USER_ID: '', USER: '', USERNAME: '' }
      );
      expect(result.status).toBe(1);
      expect(result.output).toBe(
        'Error: Could not determine your CLI identity. Set ARCHON_USER_ID or $USER.\n'
      );
    } finally {
      await removeTempTree(root);
    }
  });

  it('a refused workflow run prints only its refusal, and logs start_failed only under --verbose', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-refused-start-'));
    const home = join(root, 'home');
    const project = join(root, 'project');
    mkdirSync(home);
    mkdirSync(join(project, '.archon', 'workflows'), { recursive: true });
    writeFileSync(
      join(project, '.archon', 'workflows', 'needs-input.yaml'),
      'name: needs-input\ndescription: d\ninputs:\n  topic: { required: true }\nnodes:\n  - id: one\n    bash: echo one\n'
    );
    const env = { ARCHON_HOME: home, ARCHON_USER_ID: 'refused-start' };
    try {
      const added = await captureCli(
        ['project', 'add', '--path', project, '--folder', '--name', 'scratch', '--cwd', root],
        env
      );
      expect(added.status).toBe(0);
      const argv = ['workflow', 'run', '--workflow', 'needs-input', '--project', 'scratch'];
      const refused = await captureCli([...argv, '--cwd', root], env);
      expect(refused.status).toBe(2);
      expect(
        refused.stderr.startsWith("Error: Workflow 'needs-input' requires input 'topic'.")
      ).toBe(true);
      expect(refused.output).not.toContain('start_failed');
      // The failure still leaves evidence, below the default level.
      const verbose = await captureCli([...argv, '--verbose', '--cwd', root], env);
      expect(verbose.status).toBe(2);
      expect(verbose.output).toContain('run_start.start_failed');
    } finally {
      await removeTempTree(root);
    }
  });

  it('refuses workflow run --inputs before the store or a provider is touched', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-stray-flag-'));
    const initialized: string[] = [];
    const spies = [
      spyOn(hostProviders, 'registerHostProviders').mockImplementation(async () => {
        initialized.push('providers');
      }),
      spyOn(routeLoader, 'usesDatabaseStore').mockImplementation(async () => {
        initialized.push('store');
        return false;
      }),
    ];
    try {
      const result = await captureCli(
        ['workflow', 'run', '--inputs', 'f.json', '--json', '--cwd', root],
        { ARCHON_HOME: root }
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: expect.stringMatching(
          /^--inputs does not apply to this command\.\nUsage: archon workflow run /
        ),
      });
      expect(initialized).toEqual([]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await removeTempTree(root);
    }
  });
});

describe('isolation list and cleanup as operator operations', () => {
  /** What the CLI makes of `archon <argv>`, as `runCli` parses, checks and routes it. */
  function route(argv: string[]) {
    const { values, positionals } = parseArgs({
      args: argv,
      options: cliArgOptions,
      allowPositionals: true,
      strict: true,
    });
    const operation = operationOf(operatorDeclarations, positionals, values);
    const refusal = rejectFlags(positionals, values);
    return { accepted: refusal === undefined, operation, refusal };
  }

  // A timer installed by 0.19 carries this argv; reinstalling it is not required.
  const INSTALLED_TIMER_ARGV = ['isolation', 'cleanup', '--merged'];

  /** `archon <argv>` through `runCli`, on a scratch home of its own. */
  async function inScratchHome(argv: string[]) {
    const root = mkdtempSync(join(tmpdir(), 'archon-isolation-operation-'));
    try {
      return await captureCli(argv, { ARCHON_HOME: root });
    } finally {
      await removeTempTree(root);
    }
  }

  it('runs the merged cleanup from the exact argv an installed cleanup timer carries', async () => {
    const run = await inScratchHome(INSTALLED_TIMER_ARGV);
    expect(run.status).toBe(0);
    // What the merged cleanup prints for an install with no worktree, from its own text.
    expect(run.stdout.trim()).toBe(
      await ISOLATION_OPERATION_TEXT.isolationCleanupMerged.text(
        { projects: [], totals: { cleaned: 0, skipped: 0, failed: 0, notChecked: 0 } },
        operationTextStore()
      )
    );
    // A timer installed now carries the same argv.
    expect(isolationCleanupScheduleConfig().programArguments.slice(-3)).toEqual(
      INSTALLED_TIMER_ARGV
    );
  });

  it('serves isolation list and stale cleanup through the CLI dispatch', async () => {
    const list = await inScratchHome(['isolation', 'list', '--json']);
    expect(list.status).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual({
      ok: true,
      projects: [],
      totalEnvironments: 0,
      containers: [],
    });
    const stale = await inScratchHome(['isolation', 'cleanup', '--days', '1', '--json']);
    expect(stale.status).toBe(0);
    expect(JSON.parse(stale.stdout)).toEqual({
      ok: true,
      days: 1,
      projects: [],
      totals: { cleaned: 0, skipped: 0, failed: 0, notChecked: 0 },
    });
  });

  it('selects each cleanup by its flags, and the timer commands select none', () => {
    expect(route(['isolation', 'cleanup', '--days', '3']).operation).toBe('isolationCleanupStale');
    expect(route(['isolation', 'list']).operation).toBe('isolationList');
    expect(route(['isolation', 'cleanup', '--merged', '--include-closed']).refusal).toBeUndefined();
    expect(
      route(['isolation', 'cleanup', 'schedule', 'install', '--interval', '60']).operation
    ).toBeUndefined();
    expect(route(['isolation', 'cleanup', '--merged', '--days', '3']).refusal).toContain('--days');
    expect(route(['isolation', 'cleanup', '--days', '3', '--release-gone']).refusal).toContain(
      '--release-gone'
    );
  });

  it('refuses isolation cleanup with the usage of both cleanups', async () => {
    const result = await inScratchHome(['isolation', 'cleanup', '--json']);
    expect(result.status).toBe(1);
    const { error } = JSON.parse(result.stdout) as { error: string };
    expect(error).toContain(operationUsage(operatorDeclarations.isolationCleanupStale.cli));
    expect(error).toContain(operationUsage(operatorDeclarations.isolationCleanupMerged.cli));
  });
});

describe('a three-word operation command', () => {
  it('dispatches on all three words', () => {
    for (const [action, name] of [
      ['create', 'operatorTokenCreate'],
      ['list', 'operatorTokenList'],
      ['revoke', 'operatorTokenRevoke'],
    ] as const)
      expect(operationOf(operatorDeclarations, ['operator', 'token', action], {})).toBe(name);
    expect(operationOf(operatorDeclarations, ['operator', 'whoami'], {})).toBe('operatorWhoami');
    expect(operationOf(operatorDeclarations, ['operator-token', 'create'], {})).toBeUndefined();
  });

  it('refuses a positional past its third word', () => {
    expect(rejectFlags(['operator', 'token', 'list', 'extra'], {})).toStartWith(
      "'extra' does not apply to this command.\nUsage: archon operator token list"
    );
  });
});

describe('a cleanup flag with no cleanup selected', () => {
  it('refuses --release-gone without --merged, naming the command', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-isolation-cleanup-stray-'));
    try {
      const result = await captureCli(['isolation', 'cleanup', '--release-gone', '--json'], {
        ARCHON_HOME: root,
      });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: 'Error: --release-gone does not apply to archon isolation cleanup.',
      });
    } finally {
      await removeTempTree(root);
    }
  });
});

describe('workflow read argument refusals', () => {
  it('refuses logs with an unknown --format', async () => {
    const argv = ['workflow', 'logs', 'abc123', '--format', 'yaml', '--cwd', repoRoot];
    const result = await captureCli(argv);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--format must be');
    expect(result.stdout).toBe('');
  });
});

describe('workflow status and runs project scope', () => {
  it('uses the run-owned project after its conversation moves and returns every project with --all', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'archon-cli-status-scope-'));
    const archonHome = join(scratch, 'home');
    const projectA = join(scratch, 'project-a');
    const projectB = join(scratch, 'project-b');
    const unregisteredProject = join(scratch, 'unregistered-project');
    const plainDirectory = join(scratch, 'plain-directory');
    mkdirSync(archonHome, { recursive: true });
    mkdirSync(plainDirectory);
    mkdirSync(projectA);
    mkdirSync(projectB);
    mkdirSync(unregisteredProject);

    try {
      expect(spawnSync('git', ['init', '-q', '.'], { cwd: projectA }).status).toBe(0);
      expect(spawnSync('git', ['init', '-q', '.'], { cwd: projectB }).status).toBe(0);
      expect(spawnSync('git', ['init', '-q', '.'], { cwd: unregisteredProject }).status).toBe(0);
      const projectARoot = spawnSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: projectA,
        encoding: 'utf8',
      });
      const projectBRoot = spawnSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: projectB,
        encoding: 'utf8',
      });
      expect(projectARoot.status).toBe(0);
      expect(projectBRoot.status).toBe(0);
      const env = { ARCHON_HOME: archonHome };
      const initialize = await captureCli(
        ['workflow', 'status', '--all', '--json', '--cwd', projectA],
        env
      );
      expect({ status: initialize.status, stderr: initialize.stderr }).toEqual({
        status: 0,
        stderr: '',
      });

      const database = new Database(join(archonHome, 'archon.db'));
      try {
        const insertCodebase = database.query(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES (?, ?, ?)'
        );
        insertCodebase.run(
          'codebase-a',
          'fixture/a',
          await canonicalPath(projectARoot.stdout.trim())
        );
        insertCodebase.run(
          'codebase-b',
          'fixture/b',
          await canonicalPath(projectBRoot.stdout.trim())
        );

        const insertConversation = database.query(
          'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES (?, ?, ?, ?)'
        );
        insertConversation.run('conversation-a', 'cli', 'cli-a', 'codebase-a');
        insertConversation.run('conversation-b', 'cli', 'cli-b', 'codebase-b');

        const insertRun = database.query(
          'INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message, status) VALUES (?, ?, ?, ?, ?, ?)'
        );
        insertRun.run(
          '00000000-0000-4000-8000-00000000000a',
          'conversation-a',
          'codebase-a',
          'project-a-work',
          'test',
          'running'
        );
        insertRun.run(
          '00000000-0000-4000-8000-00000000000b',
          'conversation-b',
          'codebase-b',
          'project-b-work',
          'test',
          'paused'
        );
        database
          .query('UPDATE remote_agent_conversations SET codebase_id = ? WHERE id = ?')
          .run('codebase-b', 'conversation-a');
      } finally {
        database.close();
      }

      // Both list the runs of the project, or, asked to or in no project, of the install.
      const both = ['project-a-work', 'project-b-work'];
      for (const { from, project, names } of [
        { from: ['--cwd', projectA], project: { name: 'fixture/a' }, names: ['project-a-work'] },
        { from: ['--cwd', projectA, '--all'], project: null, names: both },
        { from: ['--cwd', unregisteredProject], project: null, names: both },
        { from: ['--cwd', plainDirectory], project: null, names: both },
      ]) {
        for (const command of ['status', 'runs']) {
          const listed = await captureCli(['workflow', command, '--json', ...from], env);
          expect({ status: listed.status, stderr: listed.stderr }).toEqual({
            status: 0,
            stderr: '',
          });
          const answer = JSON.parse(listed.stdout) as {
            project: unknown;
            runs: { workflow: string }[];
          };
          expect(answer, [command, ...from].join(' ')).toMatchObject({ project });
          expect(answer.runs.map(run => run.workflow).sort()).toEqual(names);
        }
      }

      // Neither a git checkout nor a registered folder: the text of `status` needs `--all` there.
      const read = ['workflow', 'status', '--cwd', plainDirectory];
      const text = await captureCli([...read, '--all'], env);
      expect({ status: text.status, stderr: text.stderr }).toEqual({ status: 0, stderr: '' });
      expect(text.stdout).toContain('project-a-work');
      expect(text.stdout).toContain('project-b-work');

      const refused = await captureCli(read, env);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('Not in a git repository');

      const events = await captureCli(['workflow', 'status', '--all', '--json', '--events'], env);
      expect(events.status).toBe(1);
      expect(JSON.parse(events.stdout)).toMatchObject({
        ok: false,
        error: expect.stringContaining('--events does not apply'),
      });
    } finally {
      await removeTempTree(scratch);
    }
  });
});

describe('CLI workflow event dispatch', () => {
  it('resolves a run prefix using the registered effective cwd', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'archon-cli-event-'));
    const archonHome = join(scratch, 'home');
    const repoDir = join(scratch, 'repo');
    mkdirSync(archonHome, { recursive: true });
    mkdirSync(repoDir, { recursive: true });

    try {
      expect(spawnSync('git', ['init', '-q', '.'], { cwd: repoDir }).status).toBe(0);
      const repoRoot = spawnSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: repoDir,
        encoding: 'utf8',
      });
      expect(repoRoot.status).toBe(0);

      const env = { ARCHON_HOME: archonHome };
      const initialize = await captureCli(['workflow', 'status', '--cwd', repoDir], env);
      expect({ status: initialize.status, stderr: initialize.stderr }).toEqual({
        status: 0,
        stderr: '',
      });

      const fullRunId = '0b1ee8da-1111-2222-3333-444455556666';
      const database = new Database(join(archonHome, 'archon.db'));
      try {
        database.run(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES (?, ?, ?)',
          ['codebase-1', 'fixture', await canonicalPath(repoRoot.stdout.trim())]
        );
        database.run(
          'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES (?, ?, ?, ?)',
          ['conversation-1', 'cli', 'cli-fixture', 'codebase-1']
        );
        database.run(
          'INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message) VALUES (?, ?, ?, ?, ?)',
          [fullRunId, 'conversation-1', 'codebase-1', 'fixture', 'test']
        );
      } finally {
        database.close();
      }

      const emitted = await captureCli(
        [
          'workflow',
          'event',
          'emit',
          '--run-id',
          fullRunId.slice(0, 8),
          '--type',
          'workflow_started',
          '--cwd',
          repoDir,
        ],
        env
      );
      expect({ status: emitted.status, stderr: emitted.stderr }).toEqual({ status: 0, stderr: '' });

      const verify = new Database(join(archonHome, 'archon.db'), { readonly: true });
      try {
        const event = verify
          .query<{ workflow_run_id: string; event_type: string }, []>(
            'SELECT workflow_run_id, event_type FROM remote_agent_workflow_events'
          )
          .get();
        expect(event).toEqual({
          workflow_run_id: fullRunId,
          event_type: 'workflow_started',
        });
      } finally {
        verify.close();
      }
    } finally {
      await removeTempTree(scratch);
    }
  });
});

describe('Conversation ID generation', () => {
  it('should generate 100 unique IDs in the same millisecond even with repeated Math.random values', () => {
    const clock = spyOn(Date, 'now').mockReturnValue(123);
    const random = spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const ids = new Set<string>();
      for (let i = 0; i < 100; i++) {
        ids.add(generateConversationId());
      }
      expect(ids.size).toBe(100);
    } finally {
      clock.mockRestore();
      random.mockRestore();
    }
  });
});

// All --json error-envelope tests share one contract: exit 1 and a parseable
// `{ ok: false }` payload on stdout via the shared writeJsonLine catch path.
// `jsonError` runs the invocation in process; `spawnJsonError` keeps the real
// process for the cases whose subject is the process itself.
//
// Both own an ARCHON_HOME: the no-git folder-project gate opens the Archon
// registry to decide whether an unregistered directory is a folder project,
// before it refuses the command. Inheriting the ambient home aimed that at the
// operator's ~/.archon, so the tests both mutated real state and queued behind
// whoever else held it. The registry sets `PRAGMA busy_timeout = 5000` — the
// same number as Bun's implicit per-test budget — so a contended open can spend
// the whole budget waiting. A private registry removes the contention, and
// seeding it once below keeps schema creation out of every timed body (#2982).
let jsonEnvelopeHome: string;
let cliTestHome: string;
// A git repo holding one workflow, so discovery results never depend on this checkout.
let listRepo: string;
const LONG_DESCRIPTION = 'Describes a workflow at length. '.repeat(8).trim();
let inheritedHome: string | undefined;
let inheritedDocker: string | undefined;
let inheritedWorkspace: string | undefined;

function spawnJsonError(argv: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...argv], {
    encoding: 'utf8',
    env: {
      ...process.env,
      ARCHON_TELEMETRY_DISABLED: '1',
      ARCHON_HOME: jsonEnvelopeHome,
      ...extraEnv,
    },
  });
  return { status: result.status, envelope: () => JSON.parse(result.stdout ?? '') };
}

async function jsonError(argv: string[], extraEnv: Record<string, string> = {}) {
  const result = await captureCli(argv, { ARCHON_HOME: jsonEnvelopeHome, ...extraEnv });
  return { status: result.status, envelope: () => JSON.parse(result.stdout) };
}

beforeAll(async () => {
  cliTestHome = mkdtempSync(join(tmpdir(), 'archon-cli-test-home-'));
  inheritedHome = process.env.ARCHON_HOME;
  inheritedDocker = process.env.ARCHON_DOCKER;
  inheritedWorkspace = process.env.WORKSPACE_PATH;
  process.env.ARCHON_DOCKER = '';
  process.env.WORKSPACE_PATH = '';
  process.env.ARCHON_HOME = cliTestHome;
  jsonEnvelopeHome = mkdtempSync(join(tmpdir(), 'archon-json-envelope-home-'));
  listRepo = mkdtempSync(join(tmpdir(), 'archon-cli-list-repo-'));
  spawnSync('git', ['init', '-q', '.'], { cwd: listRepo });
  mkdirSync(join(listRepo, '.archon', 'workflows'), { recursive: true });
  writeFileSync(
    join(listRepo, '.archon', 'workflows', 'described.yaml'),
    `name: described\ndescription: ${LONG_DESCRIPTION}\nnodes:\n  - id: a\n    prompt: hi\n`
  );

  // Build the registry once, here, so no timed body below pays for creating it.
  // Seeding through `jsonError` rather than a bespoke call is deliberate: it makes
  // this also the check that the helper applies its ARCHON_HOME. If that wiring is
  // ever dropped, no registry appears in the scratch home and this throws, instead
  // of every case below quietly falling back to the operator's registry again.
  const seed = await jsonError(['workflow', 'list', '--json', '--cwd', tmpdir()]);
  if (!existsSync(join(jsonEnvelopeHome, 'archon.db'))) {
    throw new Error(
      `--json envelope tests could not seed a scratch registry in ${jsonEnvelopeHome}.\n` +
        `status=${String(seed.status)}\n${JSON.stringify(seed.envelope())}`
    );
  }
});

afterAll(async () => {
  if (inheritedHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = inheritedHome;
  if (inheritedDocker === undefined) delete process.env.ARCHON_DOCKER;
  else process.env.ARCHON_DOCKER = inheritedDocker;
  if (inheritedWorkspace === undefined) delete process.env.WORKSPACE_PATH;
  else process.env.WORKSPACE_PATH = inheritedWorkspace;
  await removeTempTree(cliTestHome);
  if (jsonEnvelopeHome) await removeTempTree(jsonEnvelopeHome);
  if (listRepo) await removeTempTree(listRepo);
});

describe('workflow list arguments', () => {
  it('dispatches a named full-description request', async () => {
    const { status, envelope } = await jsonError([
      'workflow',
      'list',
      'described',
      '--full',
      '--json',
      '--cwd',
      listRepo,
    ]);

    expect(status).toBe(0);
    const output = envelope() as {
      workflows: Array<{
        name: string;
        description: string;
        descriptionTruncated: boolean;
      }>;
      errors: unknown[];
    };
    expect(output.workflows).toHaveLength(1);
    expect(output.workflows[0].name).toBe('described');
    expect(output.workflows[0].description).toBe(LONG_DESCRIPTION);
    expect(output.workflows[0].descriptionTruncated).toBe(false);
  });

  // Core no longer registers providers, so the CLI route default is what makes a
  // provider-scoped workflow parse.
  it('registers providers before discovering workflows', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'archon-cli-provider-route-'));
    try {
      mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
      spawnSync('git', ['init', '-q', '.'], { cwd: repo });
      writeFileSync(
        join(repo, '.archon', 'workflows', 'scoped.yaml'),
        'name: scoped\ndescription: Provider scoped.\nprovider: claude\nnodes:\n  - id: a\n    prompt: hi\n'
      );
      const { status, envelope } = await jsonError([
        'workflow',
        'list',
        'scoped',
        '--json',
        '--cwd',
        repo,
      ]);

      expect(status).toBe(0);
      const output = envelope() as { workflows: Array<{ name: string }>; errors: unknown[] };
      expect(output.errors).toEqual([]);
      expect(output.workflows.map(w => w.name)).toEqual(['scoped']);
    } finally {
      await removeTempTree(repo);
    }
  });

  it('reports an unknown workflow through the JSON error envelope', async () => {
    const { status, envelope } = await jsonError([
      'workflow',
      'list',
      'definitely-not-a-workflow',
      '--json',
      '--cwd',
      listRepo,
    ]);

    expect(status).toBe(2);
    expect(envelope()).toMatchObject({ ok: false, refusal: { code: 'unknown_workflow' } });
  });

  it('preserves discovery errors in a missing-workflow JSON error envelope', async () => {
    const scratchRepo = mkdtempSync(join(tmpdir(), 'archon-workflow-list-errors-'));
    try {
      const gitInit = spawnSync('git', ['init', '--quiet', scratchRepo], { encoding: 'utf8' });
      expect(gitInit.status).toBe(0);
      const workflowDir = join(scratchRepo, '.archon', 'workflows');
      mkdirSync(workflowDir, { recursive: true });
      writeFileSync(join(workflowDir, 'broken.yaml'), 'name: broken\nnodes: [\n');

      const { status, envelope } = await jsonError([
        'workflow',
        'list',
        'definitely-not-a-workflow',
        '--json',
        '--cwd',
        scratchRepo,
      ]);

      expect(status).toBe(2);
      expect(envelope()).toMatchObject({
        ok: false,
        refusal: {
          code: 'unknown_workflow',
          message: expect.stringContaining("Workflow 'definitely-not-a-workflow' not found"),
        },
        errors: [
          {
            filename: 'broken.yaml',
            errorType: 'parse_error',
          },
        ],
      });
    } finally {
      await removeTempTree(scratchRepo);
    }
  });
});

describe('main catch --json error envelope', () => {
  it('emits { ok: false } on stdout when an unhandled command error reaches the top-level catch', async () => {
    // A dry run that cannot proceed throws with no local handling, so the
    // error escapes to runCli's outer catch: the last route that could still leak bare
    // stderr text under --json.
    const { status, envelope } = await jsonError([
      'workflow',
      'dry-run',
      'definitely-not-a-workflow',
      '--json',
      '--cwd',
      listRepo,
    ]);

    expect(status).toBe(1);
    expect(envelope()).toMatchObject({ ok: false });
  });
});

describe('pre-dispatch gates --json error envelope', () => {
  it('emits { ok: false } on stdout when --cwd does not exist', async () => {
    const { status, envelope } = await jsonError([
      'workflow',
      'runs',
      '--json',
      '--cwd',
      '/does/not/exist',
    ]);

    expect(status).toBe(1);
    expect(envelope()).toMatchObject({ ok: false });
    // The path is printed as the platform resolves it (a drive letter on Windows), so only
    // the refusal itself is asserted.
    expect(envelope().error).toContain('Directory does not exist');
  });

  it('emits { ok: false } on stdout when outside a git repository', async () => {
    const { status, envelope } = await jsonError(['workflow', 'list', '--json', '--cwd', tmpdir()]);

    expect(status).toBe(1);
    expect(envelope()).toMatchObject({ ok: false });
    expect(envelope().error).toContain('Not in a git repository');
  });

  it('workflow cleanup lists in every mode from outside a git repository: it covers the whole install', async () => {
    for (const flags of [[], ['--retention'], ['--orphans']]) {
      const { status } = await jsonError(['workflow', 'cleanup', ...flags, '--cwd', tmpdir()], {
        DATABASE_URL: '',
      });
      expect(status).toBe(0);
    }
  });

  it('workflow cleanup refuses the removed positional window with the usage, removing nothing', async () => {
    const { status, envelope } = await jsonError(
      ['workflow', 'cleanup', '7', '--json', '--cwd', tmpdir()],
      { DATABASE_URL: '' }
    );
    expect(status).toBe(1);
    expect(envelope().error).toContain("'7' does not apply to this command.");
    expect(envelope().error).toContain('Usage: archon workflow cleanup [--days <n>] [--yes]');
  });

  it('home status creates nothing in a home with no store, of either kind, with telemetry on', async () => {
    // Telemetry goes to this test's own server, so an event would leave the machine for no one.
    const telemetry = Bun.serve({ port: 0, fetch: () => new Response('{}') });
    try {
      for (const config of ['', 'store: files\n']) {
        const home = mkdtempSync(join(tmpdir(), 'archon-home-status-empty-'));
        try {
          if (config) writeFileSync(join(home, 'config.yaml'), config);
          const before = readdirSync(home).sort();
          const { status, envelope } = spawnJsonError(
            ['home', 'status', '--json', '--cwd', tmpdir()],
            {
              ARCHON_HOME: home,
              DATABASE_URL: '',
              ARCHON_TELEMETRY_DISABLED: '',
              DO_NOT_TRACK: '',
              CI: '',
              // An inherited opt-out (such as POSTHOG_API_KEY=off) would turn telemetry off
              // and let this pass whatever the command does.
              POSTHOG_API_KEY: 'phc_home_status_test',
              POSTHOG_HOST: telemetry.url.origin,
            }
          );
          expect(status).toBe(1);
          expect(envelope()).toMatchObject({ ok: false });
          expect(readdirSync(home).sort()).toEqual(before);
        } finally {
          await removeTempTree(home);
        }
      }
    } finally {
      await telemetry.stop(true);
    }
  });

  it('a compiled home status leaves the home untouched, including when an option is rejected', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-home-status-binary-'));
    const home = join(root, 'home');
    mkdirSync(home);
    const preload = join(root, 'preload.ts');
    writeFileSync(
      preload,
      `
import { mock } from 'bun:test';
const bundledPath = ${JSON.stringify(join(repoRoot, 'packages/paths/src/bundled-build.ts'))};
const bundled = await import(bundledPath);
mock.module(bundledPath, () => ({ ...bundled, BUNDLED_IS_BINARY: true }));
`
    );
    try {
      for (const args of [
        ['home', 'status', '--json'],
        ['home', 'status', '--no-such-option', '--json'],
        // The manifest writer is live: another command records the install.
        ['version'],
      ]) {
        const result = spawnSync(
          process.execPath,
          ['--no-env-file', '--preload', preload, CLI_ENTRY, ...args],
          {
            cwd: tmpdir(),
            encoding: 'utf8',
            timeout: testTimeout(10_000),
            env: {
              ...process.env,
              ARCHON_HOME: home,
              ARCHON_TELEMETRY_DISABLED: '1',
              DATABASE_URL: '',
            },
          }
        );
        const wrote = readdirSync(home);
        if (args[0] === 'version') expect(wrote).toContain('install.json');
        else {
          expect(result.status).toBe(1);
          expect(wrote).toEqual([]);
        }
      }
    } finally {
      await removeTempTree(root);
    }
  });

  it('home backup and home backups reach the backup operations of the install', async () => {
    const dest = mkdtempSync(join(tmpdir(), 'archon-home-backup-cli-'));
    try {
      const env = { GITHUB_APP_PRIVATE_KEY: '', GITHUB_APP_PRIVATE_KEY_PATH: '' };
      const backup = await jsonError(['home', 'backup', '--to', dest, '--json'], env);
      expect(backup.status).toBe(0);
      const backedUp = backup.envelope() as { ok: true; path: string; database: unknown };
      expect(backedUp).toMatchObject({ ok: true, database: { quickCheck: 'ok' } });
      const listed = await jsonError(['home', 'backups', '--from', dest, '--json'], env);
      expect(listed.status).toBe(0);
      expect(listed.envelope()).toMatchObject({
        ok: true,
        backups: [{ path: backedUp.path }],
        unreadable: [],
      });
    } finally {
      await removeTempTree(dest);
    }
  });

  it('a refused home restore opens no store: an empty home stays without one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'archon-home-restore-cli-'));
    try {
      const refused = await jsonError(
        ['home', 'restore', '--backup', join(home, 'archon-backup-missing'), '--json'],
        { ARCHON_HOME: home, DATABASE_URL: '', ARCHON_TELEMETRY_DISABLED: '1' }
      );
      expect(refused.status).toBe(2);
      expect(refused.envelope()).toMatchObject({ ok: false, refusal: { code: 'backup_missing' } });
      expect(existsSync(join(home, 'archon.db'))).toBe(false);
    } finally {
      await removeTempTree(home);
    }
  });

  it('home status reads a SQLite home while another connection holds a write transaction', async () => {
    const home = mkdtempSync(join(tmpdir(), 'archon-home-status-busy-'));
    try {
      await new SqliteAdapter(join(home, 'archon.db')).close();
      const writer = new Database(join(home, 'archon.db'));
      writer.run('BEGIN IMMEDIATE');
      try {
        const { status, envelope } = await jsonError(
          ['home', 'status', '--json', '--cwd', tmpdir()],
          {
            ARCHON_HOME: home,
            DATABASE_URL: '',
          }
        );
        expect(status).toBe(0);
        expect(envelope()).toMatchObject({ store: { kind: 'sqlite', events: 0 }, failed: [] });
      } finally {
        writer.run('ROLLBACK');
        writer.close();
      }
    } finally {
      await removeTempTree(home);
    }
  });

  it('home status reads a checkpointed SQLite home with no write-ahead log, creating none', async () => {
    const home = mkdtempSync(join(tmpdir(), 'archon-home-status-quiet-'));
    try {
      const path = join(home, 'archon.db');
      await new SqliteAdapter(path).close();
      const checkpoint = new Database(path);
      checkpoint.run('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpoint.close();
      for (const sidecar of [`${path}-wal`, `${path}-shm`]) rmSync(sidecar, { force: true });
      const before = readdirSync(home).sort();
      const { status, envelope } = await jsonError(
        ['home', 'status', '--json', '--cwd', tmpdir()],
        {
          ARCHON_HOME: home,
          DATABASE_URL: '',
        }
      );
      expect(status).toBe(0);
      expect(envelope()).toMatchObject({ store: { kind: 'sqlite' }, failed: [] });
      expect(readdirSync(home).sort()).toEqual(before);
    } finally {
      await removeTempTree(home);
    }
  });

  it('home takes only the status subcommand', async () => {
    for (const argv of [['home'], ['home', 'clean']]) {
      const refused = await jsonError([...argv, '--json', '--cwd', tmpdir()], { DATABASE_URL: '' });
      expect(refused.status).toBe(1);
      expect(refused.envelope()).toMatchObject({ ok: false });
    }
  });

  it('lets workflow attention past the git gate in every scope', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'archon-attention-outside-'));
    try {
      const project = projectKeyForCodebase(null, await canonicalPath(outside));
      const attention = async (scope: string[]) => {
        const { status, envelope } = await jsonError([
          'workflow',
          'attention',
          ...scope,
          '--json',
          '--cwd',
          outside,
        ]);
        return { status, envelope: envelope() };
      };
      for (const scope of [['--all'], []])
        expect(await attention(scope)).toMatchObject({
          status: 0,
          envelope: { ok: true, action: 'attention', items: [] },
        });
      // The directory's own key names no codebase: past the gate, project resolution refuses it.
      expect(await attention(['--project', project])).toMatchObject({
        status: 2,
        envelope: { ok: false, action: 'attention', refusal: { code: 'unknown_project' } },
      });
    } finally {
      await removeTempTree(outside);
    }
  });

  it('lets the --item-of read past the git gate: it acts on the run, not the directory', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'archon-item-of-outside-'));
    try {
      const args = ['workflow', 'runs', '--item-of', 'no-such-run', '--json', '--cwd', outside];
      const { status, envelope } = await jsonError(args);
      // The command answered for the run; the gate would have refused the directory.
      expect([status, envelope()]).toEqual([
        2,
        {
          ok: false,
          run: 'no-such-run',
          refusal: { code: 'no_item', message: expect.stringContaining('is not on an item') },
        },
      ]);
    } finally {
      await removeTempTree(outside);
    }
  });

  it('lists the runs of the project it runs in, else the whole install, and says which', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'archon-run-list-')));
    const home = join(outside, 'home');
    const cli = (cwd: string, ...args: string[]) =>
      captureCli([...args, '--cwd', cwd], { ARCHON_HOME: home, DATABASE_URL: '' });
    try {
      for (const dir of ['project', 'plain', 'repo']) mkdirSync(join(outside, dir));
      expect(spawnSync('git', ['init', '-q'], { cwd: join(outside, 'repo') }).status).toBe(0);
      const project = join(outside, 'project');
      const added = await cli(project, 'project', 'add', '--path', project, '--folder');
      expect(added.status, added.stdout + added.stderr).toBe(0);
      const list = async (cwd: string, ...flags: string[]) => {
        const { status, stdout } = await cli(cwd, 'workflow', 'runs', ...flags, '--json');
        return { status, answer: JSON.parse(stdout) as Record<string, unknown> };
      };
      expect(await list(project)).toMatchObject({
        status: 0,
        answer: { ok: true, project: { name: 'project' }, runs: [], total: 0, next: null },
      });
      for (const [cwd, ...flags] of [
        [project, '--all'],
        [join(outside, 'plain')],
        [join(outside, 'repo')],
      ] as const)
        expect(await list(cwd, ...flags)).toMatchObject({
          status: 0,
          answer: { ok: true, project: null },
        });
      const text = await cli(join(outside, 'plain'), 'workflow', 'runs');
      expect(text.stdout).toBe(
        '(not a registered project — showing all runs)\nNo workflow runs found.\n'
      );
      // A mistyped directory is not a list of the whole install.
      expect(await list(join(outside, 'gone'))).toEqual({
        status: 1,
        answer: { ok: false, error: `Directory does not exist: ${join(outside, 'gone')}` },
      });
      for (const flags of [
        ['--limit', '501'],
        ['--status', 'bogus'],
        ['--open', '--status', 'failed'],
      ])
        expect(await list(project, ...flags)).toMatchObject({
          status: 2,
          answer: { ok: false, refusal: { code: 'input_invalid' } },
        });
    } finally {
      await removeTempTree(outside);
    }
  });

  // `get`, `logs`, `artifacts` and `wait <run-id>` read one run by id. A full id needs no
  // project; a short prefix resolves only in a project and is refused elsewhere.
  describe('by-id run reads', () => {
    const runId = '6b50458b-0000-4000-8000-000000000000';
    const prefix = runId.slice(0, 8);
    const missing = '7b50458b-0000-4000-8000-000000000000';
    const reads = ['get', 'logs', 'artifacts', 'wait'];
    const transcriptLine = '{"type":"by-id-marker"}';
    // Scratch directories: `project` is a registered folder project and `retired` a
    // registered repository checkout whose `.git` is gone; the others are in no project.
    const dirs = {
      home: '',
      plain: '',
      bare: '',
      checkout: '',
      project: '',
      retired: '',
      repo: '',
      parent: '',
    };
    // A run in the registered git checkout `repo`, read by the prefix `workflow runs` shows.
    const repoRunId = '5c50458b-0000-4000-8000-000000000000';
    // Runs in a checkout and in a nested checkout inside it, sharing one prefix.
    const parentRunId = 'ab50458b-0000-4000-8000-000000000001';
    const nestedRunId = 'ab50458b-0000-4000-8000-000000000002';

    beforeAll(async () => {
      for (const key of Object.keys(dirs) as (keyof typeof dirs)[]) {
        dirs[key] = mkdtempSync(join(tmpdir(), `archon-by-id-${key}-`));
      }
      mkdirSync(join(dirs.project, 'sub'));
      mkdirSync(join(dirs.retired, 'sub'));
      // The run's output lives under its recorded root, where logs and artifacts read it.
      const outputRoot = join(dirs.home, 'run-output');
      mkdirSync(getRunArtifactsDirForRoot(outputRoot, runId), { recursive: true });
      writeFileSync(join(getRunArtifactsDirForRoot(outputRoot, runId), 'report.md'), 'done\n');
      mkdirSync(dirname(getRunLogPathForRoot(outputRoot, runId)), { recursive: true });
      writeFileSync(getRunLogPathForRoot(outputRoot, runId), `${transcriptLine}\n`);
      const bare = spawnSync('git', ['init', '-q', '--bare', '.'], { cwd: dirs.bare });
      const checkout = spawnSync('git', ['init', '-q', '.'], { cwd: dirs.checkout });
      const repo = spawnSync('git', ['init', '-q', '.'], { cwd: dirs.repo });
      if (bare.status !== 0 || checkout.status !== 0 || repo.status !== 0) {
        throw new Error('git init failed');
      }
      mkdirSync(join(dirs.repo, 'src'));
      // A nested checkout retired by moving its `.git` aside, inside a live parent checkout.
      const nested = join(dirs.parent, 'nested');
      mkdirSync(nested);
      const parent = spawnSync('git', ['init', '-q', '.'], { cwd: dirs.parent });
      const nestedInit = spawnSync('git', ['init', '-q', '.'], { cwd: nested });
      if (parent.status !== 0 || nestedInit.status !== 0) throw new Error('git init failed');
      renameSync(join(nested, '.git'), join(nested, '.git-retired'));
      // A private copy of the seeded registry, so the run stays out of other cases.
      copyFileSync(join(jsonEnvelopeHome, 'archon.db'), join(dirs.home, 'archon.db'));
      const db = new Database(join(dirs.home, 'archon.db'));
      try {
        // The run belongs to the registered folder project; the other directories are outside it.
        db.run(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES (?, ?, ?, ?)',
          ['codebase', 'fixture/by-id', await canonicalPath(dirs.project), 'folder']
        );
        db.run(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES (?, ?, ?, ?)',
          ['retired', 'fixture/retired', await canonicalPath(dirs.retired), 'repo']
        );
        db.run(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES (?, ?, ?, ?)',
          ['repo', 'fixture/repo', await canonicalPath(dirs.repo), 'repo']
        );
        db.run(
          'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES (?, ?, ?, ?)',
          ['conversation', 'cli', 'by-id-test', 'codebase']
        );
        db.run(
          'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES (?, ?, ?, ?)',
          ['repo-conversation', 'cli', 'by-id-repo', 'repo']
        );
        for (const [id, dir, runOfIt] of [
          ['parent', dirs.parent, parentRunId],
          ['nested', join(dirs.parent, 'nested'), nestedRunId],
        ] as const) {
          db.run(
            'INSERT INTO remote_agent_codebases (id, name, default_cwd, kind) VALUES (?, ?, ?, ?)',
            [id, `fixture/${id}`, await canonicalPath(dir), 'repo']
          );
          db.run(
            'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, codebase_id) VALUES (?, ?, ?, ?)',
            [`${id}-conversation`, 'cli', `by-id-${id}`, id]
          );
          db.run(
            'INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message, status) VALUES (?, ?, ?, ?, ?, ?)',
            [runOfIt, `${id}-conversation`, id, 'by-id-test', '', 'completed']
          );
        }
        db.run(
          'INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message, status) VALUES (?, ?, ?, ?, ?, ?)',
          [repoRunId, 'repo-conversation', 'repo', 'by-id-test', '', 'completed']
        );
        db.run(
          'INSERT INTO remote_agent_workflow_runs (id, conversation_id, codebase_id, workflow_name, user_message, status, output_root) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [runId, 'conversation', 'codebase', 'by-id-test', '', 'completed', outputRoot]
        );
      } finally {
        db.close();
      }
    });

    afterAll(async () => {
      for (const dir of Object.values(dirs)) if (dir) await removeTempTree(dir);
    });

    // The caller's own directory, which the gate resolves the same from --cwd as from
    // the process cwd. `logs` takes no --json: it prints the transcript on stdout and a
    // refusal on stderr.
    async function read(cwd: string, args: string[]) {
      const json = args[0] !== 'logs';
      const result = await captureCli(
        ['workflow', ...args, ...(json ? ['--json'] : []), '--cwd', cwd],
        { ARCHON_HOME: dirs.home }
      );
      return {
        status: result.status,
        answer: json ? (JSON.parse(result.stdout) as Record<string, unknown>) : null,
        stdout: result.stdout,
        text: json ? result.stdout : result.stderr,
      };
    }

    it('reads a full id from a plain directory, a bare repository and a retired checkout', async () => {
      for (const cwd of [dirs.plain, dirs.bare, dirs.retired, join(dirs.retired, 'sub')]) {
        const { status, answer } = await read(cwd, ['get', runId]);
        expect({ cwd, status, answer }).toMatchObject({
          cwd,
          status: 0,
          answer: { ok: true, kind: 'run', id: runId, project: { id: 'codebase' } },
        });
      }
    });

    it('lets logs, artifacts and wait reach the run by full id from a bare repository', async () => {
      expect(await read(dirs.bare, ['wait', runId])).toMatchObject({
        status: 0,
        answer: { ok: true, runId },
      });
      const artifacts = await read(dirs.bare, ['artifacts', runId]);
      expect({ status: artifacts.status, files: artifacts.answer?.files }).toEqual({
        status: 0,
        files: ['report.md'],
      });
      const logs = await read(dirs.bare, ['logs', runId]);
      expect({ status: logs.status, stdout: logs.stdout }).toEqual({
        status: 0,
        stdout: `${transcriptLine}\n`,
      });
    });

    it.each([
      ['a plain directory', 'plain'],
      ['an unregistered checkout', 'checkout'],
    ] as const)('refuses a short prefix from %s and names the full id', async (_, dir) => {
      for (const subcommand of reads) {
        const { status, text } = await read(dirs[dir], [subcommand, prefix]);
        expect({ subcommand, status }).toEqual({ subcommand, status: 1 });
        expect(text).toContain('pass the full run id');
      }
    });

    it('resolves a prefix listed by workflow runs from a subdirectory of the git checkout', async () => {
      const src = join(dirs.repo, 'src');
      const runs = await captureCli(['workflow', 'runs', '--json', '--cwd', src], {
        ARCHON_HOME: dirs.home,
      });
      expect(runs.stdout).toContain(repoRunId);
      const { status, answer } = await read(src, ['get', repoRunId.slice(0, 8)]);
      expect({ status, answer }).toMatchObject({ status: 0, answer: { id: repoRunId } });
    });

    it('resolves a prefix to the run workflow runs lists, in a retired nested checkout', async () => {
      // The gate maps the former nested root to the parent checkout, for both commands.
      const nested = join(dirs.parent, 'nested');
      const runs = await captureCli(['workflow', 'runs', '--json', '--cwd', nested], {
        ARCHON_HOME: dirs.home,
      });
      expect(runs.stdout).toContain(parentRunId);
      expect(runs.stdout).not.toContain(nestedRunId);
      const { status, answer } = await read(nested, ['get', parentRunId.slice(0, 8)]);
      expect({ status, answer }).toMatchObject({ status: 0, answer: { id: parentRunId } });
    });

    it("resolves a short prefix from a subdirectory of the run's folder project", async () => {
      const { status, answer } = await read(join(dirs.project, 'sub'), ['get', prefix]);
      expect({ status, answer }).toMatchObject({ status: 0, answer: { id: runId } });
    });

    // A process: the boot reads --chat-project-id from argv (workflow-scope.ts).
    it('resolves a short prefix in the selected chat project, even from a bare repository', () => {
      const result = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'workflow', 'artifacts', prefix, '--chat-project-id', 'codebase', '--json'],
        {
          cwd: dirs.bare,
          encoding: 'utf8',
          env: { ...process.env, ARCHON_TELEMETRY_DISABLED: '1', ARCHON_HOME: dirs.home },
        }
      );
      expect({ status: result.status, answer: JSON.parse(result.stdout) }).toMatchObject({
        status: 0,
        answer: { runId },
      });
    });

    it('refuses a full id that names no run', async () => {
      const refused = { status: 2, answer: { ok: false, refusal: { code: 'unknown_run' } } };
      for (const command of ['get', 'wait', 'artifacts'])
        expect(await read(dirs.plain, [command, missing]), command).toMatchObject(refused);
    });

    it('keeps the project gate for wait --item', async () => {
      // `wait --item` resolves its item in the directory's project, so it still needs one.
      expect((await read(dirs.plain, ['wait', '--item', 'x'])).answer?.error).toContain(
        'Not in a git repository'
      );
    });
  });

  it('leaves the default home untouched when the gate opens the registry', async () => {
    // Same command as the case above — the one route here that opens the
    // registry — but with the child's home directory pointed at a scratch tree,
    // so `<sentinel>/.archon` is what `getArchonHome()` would resolve to if the
    // helper's ARCHON_HOME stopped reaching the child. It must stay absent: the
    // registry belongs in the test-owned home, never the ambient one.
    const sentinel = mkdtempSync(join(tmpdir(), 'archon-json-envelope-sentinel-'));
    try {
      const { status } = spawnJsonError(['workflow', 'list', '--json', '--cwd', tmpdir()], {
        HOME: sentinel,
        USERPROFILE: sentinel,
      });

      expect(status).toBe(1);
      expect(existsSync(join(sentinel, '.archon'))).toBe(false);
      expect(existsSync(join(jsonEnvelopeHome, 'archon.db'))).toBe(true);
    } finally {
      await removeTempTree(sentinel);
    }
  });

  it('emits { ok: false } on stdout for an unknown command instead of usage text', () => {
    const { status, envelope } = spawnJsonError(['boguscmd', '--json']);

    expect(status).toBe(1);
    expect(envelope()).toMatchObject({ ok: false });
  });

  it('emits { ok: false } on stdout when arg parsing rejects an unknown flag', () => {
    const { status, envelope } = spawnJsonError(['workflow', 'list', '--json', '--bogus-flag']);

    expect(status).toBe(1);
    expect(envelope()).toMatchObject({ ok: false });
  });

  it.each([
    ['workflow get without a run id', ['workflow', 'get']],
    ['plugin without a subcommand', ['plugin']],
    ['script types without --out', ['script', 'types']],
  ])('emits { ok: false } on stdout for %s', async (_label, argv) => {
    const { status, envelope } = await jsonError([...argv, '--json']);
    expect({ status, envelope: envelope() }).toMatchObject({ status: 1, envelope: { ok: false } });
  });
});

/** One wrong call of each command outside the operator table that checks its own arguments. */
const WRONG_USES: readonly (readonly [command: string, args: string[], says?: string])[] = [
  ['ai alias set', ['@x', 'claude'], 'a provider and a model'],
  ['ai alias unset', []],
  ['ai default', [], 'Providers: '],
  ['ai key set', [], 'Vendors: '],
  ['ai login', ['anthropic'], 'Every stored credential has a name'],
  ['ai logout', []],
  ['ai tier set', ['large', 'claude'], '(small, medium, large), a provider and a model'],
  ['ai tier unset', []],
  ['chat', ['']],
  ['event add', []],
  ['event remove', []],
  ['event set', [], '--no-labellers'],
  ['event source add', []],
  ['event source remove', []],
  ['event source set', ['x'], 'Pass what to set: --every'],
  ['home backup-schedule', ['install'], 'Pass --to <dir> and --keep <n>.'],
  ['pack bindings', ['x'], '--labellers'],
  ['pack graph', []],
  ['plugin add', []],
  ['project config', []],
  ['provider add', []],
  ['script preload', []],
  ['script types', ['--check'], 'need --out <file>'],
  ['skill export', []],
  ['start execute', ['x']],
  ['start inspect', []],
  ['trigger add', []],
  ['trigger drain', []],
  ['trigger fire', [], '--delivery-id'],
  ['trigger remove', []],
  ['trigger schedule', ['install'], '--binding <file>'],
  ['trigger set', ['x'], 'Pass what to set: --at'],
  ['user link', ['x']],
  ['user role', ['x']],
  ['workflow artifacts', []],
  ['workflow dry-run', [], '--input-file'],
  ['workflow event emit', ['--run-id', 'x'], '--type is required'],
  ['workflow logs', []],
  ['workflow notice', []],
  ['workflow result', ['x']],
  ['workflow types', []],
  ['workflow wait', ['x', '--item', 'y'], 'not both'],
];

describe('a command used wrongly', () => {
  it.each(WRONG_USES)('%s %j shows the line of its --help', async (command, args, says = '') => {
    const words = command.split(' ');
    const result = await captureCli([...words, ...args, '--cwd', listRepo], {
      ARCHON_HOME: jsonEnvelopeHome,
    });
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 1, stdout: '' });
    expect(result.stderr).toContain(says);
    // Its own entry, not a sibling's: `ai tier` has one for each of its words.
    const specs = helpEntries
      .map(({ spec }) => spec)
      .filter(spec => `${spec} `.startsWith(`${command} `));
    expect(specs).toHaveLength(1);
    const lines = result.stderr.trimEnd().split('\n');
    const usage = lines.filter(line => line.startsWith('Usage: '));
    expect(usage).toEqual([`Usage: archon ${specs[0]}`]);
    expect(renderHelpFor(words)).toContain(`\n  ${specs[0]}`);
    // Every flag the command declares reaches the operator, in the line or an option row.
    const rows = lines.filter(line => /^ {2}\S/.test(line));
    const path = declaredCommand([...words, ...args]).path.join(' ');
    expect(flagsIn([...usage, ...rows].join('\n'))).toEqual(
      expect.arrayContaining([...(COMMANDS[path]?.flags ?? [])])
    );
  });

  it('prints one document with --json', async () => {
    const argv = ['workflow', 'dry-run', '--json', '--cwd', listRepo];
    const { status, envelope } = await jsonError(argv);
    expect(status).toBe(1);
    expect(envelope()).toEqual({ ok: false, error: expect.stringContaining('--input-file') });
  });
});

describe('setup argument refusals', () => {
  it.each([
    ['an invalid setup --scope', ['setup', '--scope', 'bogus'], 'Invalid --scope: "bogus"'],
    [
      'setup --scope project outside a git repo',
      ['setup', '--scope', 'project', '--cwd', tmpdir()],
      '--scope project requires running from inside a git repository',
    ],
  ])('refuses %s', async (_label, argv, refusal) => {
    const result = await captureCli(argv, { ARCHON_HOME: jsonEnvelopeHome });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(refusal);
  });
});

/** What `archon <argv>` prints, on a scratch home it must leave as it was, its store unopened. */
async function refusedUntouched(argv: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'archon-refused-'));
  const store = spyOn(routeLoader, 'usesDatabaseStore');
  try {
    const result = await captureCli(argv, { ARCHON_HOME: home });
    expect(store).not.toHaveBeenCalled();
    // No config, database or install record.
    expect(readdirSync(home)).toEqual([]);
    return result;
  } finally {
    store.mockRestore();
    await removeTempTree(home);
  }
}

describe('a word the command does not read', () => {
  it.each([
    [['doctor', '/other/dir', '--json'], '/other/dir'],
    [['version', 'extra'], 'extra'],
    [['ai', 'tier', 'list', 'extra', '--json'], 'extra'],
    [['ai', 'default', 'claude', 'sonnet', 'extra'], 'extra'],
    [['update', '1.2.3', '--json'], '1.2.3'],
    [['trigger', 'check', 'my-rule.json', '--json'], 'my-rule.json'],
    [['trigger', 'list', 'extra', '--json'], 'extra'],
    [['workflow', 'runs', '3fa9c1d2', '--json'], '3fa9c1d2'],
    [['workflow', 'runs', '--item', 'x', 'extra', '--json'], 'extra'],
    [['workflow', 'event', 'emit', '--run-id', 'x', '--type', 'node_started', 'extra'], 'extra'],
  ])('%j is refused by name and does nothing else', async (argv, word) => {
    const { status, stdout, stderr } = await refusedUntouched(argv);
    expect(status).toBe(1);
    const says = expect.stringContaining(`'${word}'`);
    if (argv.includes('--json')) expect(JSON.parse(stdout)).toEqual({ ok: false, error: says });
    else {
      expect(stderr).toEqual(says);
      // The command's help, and nothing the command itself prints.
      expect(stdout.trimEnd()).toBe(renderHelpFor(argv).trimEnd());
    }
  });

  it.each([
    [['ai', 'key', 'set', 'openrouter', 'sk-fake-123', '--name', 'work']],
    [['ai', 'login', 'anthropic', 'sk-fake-123', '--token', '--name', 'work']],
    [['auth', 'github', 'sk-fake-123']],
    [['setup', 'sk-fake-123']],
  ])('%j is refused without repeating a word that may be a credential', async argv => {
    const { status, stdout, stderr } = await refusedUntouched(argv);
    expect(status).toBe(1);
    expect(stdout + stderr).not.toContain('sk-fake-123');
  });
});

describe('--json on a command that prints only text', () => {
  const NO_OUTPUT = 'It has no JSON output.';
  it.each([
    [['version'], 'version', NO_OUTPUT],
    [['--version'], 'version', NO_OUTPUT],
    [['help'], 'help', NO_OUTPUT],
    [['user', 'list'], 'user list', NO_OUTPUT],
    [['chat', 'hi'], 'chat', NO_OUTPUT],
    [['ai', 'tier', 'set', 'small', 'claude', 'haiku'], 'ai tier set', NO_OUTPUT],
    [['plugin', 'add', 'x/y'], 'plugin add', NO_OUTPUT],
    [['start', 'execute', 'x', '--host', 'h'], 'start execute', NO_OUTPUT],
    [['state', 'get', 'x', '--raw'], 'state get --raw', NO_OUTPUT],
    [
      ['workflow', 'logs', 'x'],
      'workflow logs',
      'It already prints JSON, one document per line; --format text prints it as text.',
    ],
  ])('refuses %j in JSON and does nothing else', async (argv, path, reason) => {
    const result = await refusedUntouched([...argv, '--json']);
    expect({ ...result, stdout: JSON.parse(result.stdout) }).toMatchObject({
      status: 1,
      stdout: { ok: false, error: `Error: --json does not apply to archon ${path}. ${reason}` },
      stderr: '',
    });
  });

  it('is accepted where Archon itself passes it: an update, the wake timer and a run', () => {
    const json = true;
    for (const [positionals, values] of [
      [['trigger', 'check'], { json }],
      [['validate', 'workflows'], { json, 'workflow-source': 'src' }],
      [['workflow', 'wake'], { json, watch: true }],
      [['forge', 'pr.view'], { json, 'data-file': 'request.json' }],
    ] as const)
      expect(rejectFlags(positionals, values), positionals.join(' ')).toBeUndefined();
  });
});

describe('number flag refusals', () => {
  const cases: [string, string[], number, string][] = [
    [
      'a non-positive wait timeout',
      ['workflow', 'wait', 'some-run-id', '--timeout', '0'],
      1,
      '--timeout must be a positive number',
    ],
    ['a non-positive runs limit', ['workflow', 'runs', '--limit', '0'], 2, 'limit: Too small'],
    ['a runs limit above a page', ['workflow', 'runs', '--limit', '501'], 2, 'as after'],
    ...['0x10', '1e1', ' 5'].flatMap(limit =>
      [
        ['workflow', 'runs'],
        ['workflow', 'items'],
        ['trigger', 'list'],
      ].map((command): [string, string[], number, string] => [
        `'${limit}' as the limit of ${command.join(' ')}`,
        [...command, '--limit', limit],
        1,
        `takes a whole number, not '${limit}'`,
      ])
    ),
  ];

  for (const [name, args, exit, error] of cases) {
    it(`refuses ${name}`, async () => {
      const { status, envelope } = await jsonError([...args, '--json', '--cwd', listRepo]);

      expect(status).toBe(exit);
      const { ok, error: failure, refusal } = envelope();
      expect(ok).toBe(false);
      expect(failure ?? refusal?.message).toContain(error);
    });
  }
});

describe('log level of an invocation', () => {
  type Given = Partial<Pick<Parameters<typeof commandLogLevel>[0], 'explicit' | 'unattended'>>;
  /** The level `line` logs at, its mode named by `modeOf` as for a real invocation. */
  const level = (line: string, given: Given) => {
    const words = line.split(' ');
    const values = Object.fromEntries(
      words.filter(word => word.startsWith('--')).map(word => [word.slice(2), true])
    );
    const path = modeOf(
      words.filter(word => !word.startsWith('--')),
      values
    )?.path;
    return commandLogLevel({ path, values, explicit: undefined, unattended: false, ...given });
  };

  it.each<[string, Given, ReturnType<typeof commandLogLevel>]>([
    ['workflow list', {}, 'silent'],
    ['workflow attention', {}, 'silent'],
    ['workflow wake', {}, 'silent'],
    ['workflow signal', {}, 'silent'],
    ['serve', {}, 'info'],
    ['serve --download-only', {}, 'silent'],
    ['workflow attention --watch', {}, 'warn'],
    ['workflow wake --watch', {}, 'warn'],
    ['trigger fire', { unattended: true }, 'warn'],
    ['workflow list --json', { explicit: 'debug' }, 'silent'],
    ['workflow wake --watch --json', {}, 'silent'],
    ['workflow logs', { explicit: 'debug' }, 'silent'],
    ['workflow list --verbose', {}, 'debug'],
    ['workflow list', { explicit: 'info' }, 'info'],
    ['start execute', { explicit: 'error', unattended: true }, 'error'],
    ['workflow list --quiet', {}, 'silent'],
    ['workflow list --quiet', { explicit: 'info' }, 'warn'],
    ['workflow list --quiet', { explicit: 'error' }, 'error'],
    ['serve --quiet', {}, 'warn'],
  ])('%s %j logs at %s', (line, given, expected) => {
    expect(level(line, given)).toBe(expected);
  });

  it('a failed command prints its error alone, and its records with LOG_LEVEL', async () => {
    const home = mkdtempSync(join(tmpdir(), 'archon-cli-failure-'));
    try {
      const fail = (logLevel: string) =>
        captureCli(['ai', 'tier', 'set', 'small', 'claude', 'haiku', '--scope', 'install'], {
          ARCHON_HOME: home,
          LOG_LEVEL: logLevel,
        });
      // The command refuses to write a config that would not load.
      writeFileSync(join(home, 'config.yaml'), 'assistants:\n  claude: 5\n');
      const failed = await fail('');
      expect(failed.status).toBe(1);
      expect(failed.stderr.trim()).not.toBe('');
      expect(failed.stderr.trim().split('\n')).toHaveLength(1);
      expect(failed.stderr).not.toContain('"level"');
      expect((await fail('info')).stderr).toContain('"level":50');
    } finally {
      await removeTempTree(home);
    }
  });
});

describe('log output channel (#3444)', () => {
  // The contract is the split between the process's stdout and stderr, so the
  // CLI runs as a subprocess.
  const logRecords = (text: string): Record<string, unknown>[] =>
    text
      .split('\n')
      .filter(line => line.startsWith('{"level"'))
      .map(line => JSON.parse(line) as Record<string, unknown>);

  it('prints a warning in place of its record, and the record with LOG_LEVEL', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-cli-log-channel-'));
    const repo = join(root, 'repo');
    const workflows = join(repo, '.archon', 'workflows');
    mkdirSync(workflows, { recursive: true });
    spawnSync('git', ['init', '-q', '.'], { cwd: repo });
    writeFileSync(
      join(workflows, 'listed.yaml'),
      'name: listed\ndescription: The listed workflow.\nnodes:\n  - id: a\n    bash: echo a\n'
    );
    // Another workflow with an authoring problem: discovery parses it on every listing,
    // which must not log it at the default level. `validate` rendering such a parse
    // warning is proved in commands/validate.test.ts.
    writeFileSync(
      join(workflows, 'typo.yaml'),
      'name: typo\ndescription: Has a typo.\nnodes:\n  - id: b\n    bash: echo b\n    contxt: fresh\n'
    );
    // A problem no result carries: the operator must still hear of it, on stderr.
    writeFileSync(
      join(workflows, 'bad-tags.yaml'),
      'name: bad-tags\ndescription: Bad tags.\ntags: nope\nnodes:\n  - id: c\n    bash: echo c\n'
    );
    const list = (logLevel: string): { status: number | null; stdout: string; stderr: string } =>
      spawnSync(process.execPath, [CLI_ENTRY, 'workflow', 'list', 'listed', '--full'], {
        cwd: repo,
        encoding: 'utf8',
        env: {
          ...process.env,
          ARCHON_HOME: join(root, 'home'),
          ARCHON_TELEMETRY_DISABLED: '1',
          DATABASE_URL: '',
          LOG_LEVEL: logLevel,
        },
      });

    try {
      const listed = list('');
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain('The listed workflow.');
      expect(logRecords(listed.stdout + listed.stderr)).toEqual([]);
      expect(listed.stderr).toContain('bad-tags.yaml');
      const logged = list('warn');
      expect(logRecords(logged.stdout)).toEqual([]);
      // bad-tags.yaml warns; typo.yaml's unknown key logs only at debug.
      const records = logRecords(logged.stderr);
      expect(records.length).toBeGreaterThan(0);
      expect(records.every(r => Number(r.level) >= 40)).toBe(true);
    } finally {
      await removeTempTree(root);
    }
  }, 30_000);
});

it('CLI cleanup retains historical Telegram workspaces with no adapter credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-cli-retention-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const worktree = join(root, 'worktree');
  mkdirSync(repo);
  mkdirSync(home);
  try {
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    expect(
      spawnSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.com',
          'commit',
          '--allow-empty',
          '-qm',
          'initial',
        ],
        { cwd: repo }
      ).status
    ).toBe(0);
    expect(
      spawnSync('git', ['worktree', 'add', '-qb', 'retained', worktree], { cwd: repo }).status
    ).toBe(0);
    const db = new SqliteAdapter(join(home, 'archon.db'));
    try {
      await db.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb', 'repo', $1)",
        [repo]
      );
      await db.query(
        "INSERT INTO remote_agent_isolation_environments (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, created_by_platform, created_at) VALUES ('retained', 'cb', 'thread', 'chat', 'worktree', $1, 'retained', 'telegram', datetime('now', '-30 days'))",
        [worktree]
      );
    } finally {
      await db.close();
    }
    const result = await captureCli(
      ['isolation', 'cleanup', '--days', '7', '--json', '--cwd', repo],
      { ARCHON_HOME: home, TELEGRAM_BOT_TOKEN: '', SLACK_BOT_TOKEN: '', DISCORD_BOT_TOKEN: '' }
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      totals: { cleaned: 0, failed: 0 },
      projects: [{ worktrees: [] }],
    });
    expect(JSON.parse(result.stdout).projects[0].repositoryGone).toBeUndefined();
    expect(existsSync(worktree)).toBe(true);
    const verify = new Database(join(home, 'archon.db'), { readonly: true });
    try {
      expect(
        verify
          .query("SELECT status FROM remote_agent_isolation_environments WHERE id = 'retained'")
          .get()
      ).toEqual({ status: 'active' });
    } finally {
      verify.close();
    }
  } finally {
    await removeTempTree(root);
  }
});

it('CLI isolation complete ignores an unrelated legacy codebase path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-cli-complete-legacy-'));
  const repo = join(root, 'repo');
  try {
    expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    const db = new SqliteAdapter(join(root, 'archon.db'));
    try {
      for (const [id, cwd] of [
        ['target', await canonicalPath(repo)],
        ['legacy', './old-repo'],
      ]) {
        await db.query(
          'INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ($1, $1, $2)',
          [id, cwd]
        );
        await db.query(
          `INSERT INTO remote_agent_isolation_environments
           (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, created_by_platform)
           VALUES ($1, $1, 'task', $1, 'worktree', $2, $1, 'cli')`,
          [id, join(root, id)]
        );
      }
    } finally {
      await db.close();
    }
    const result = await captureCli(
      ['isolation', 'complete', '--branch', 'target', '--force', '--cwd', repo],
      { ARCHON_HOME: root }
    );
    expect({ stdout: result.stdout, stderr: result.stderr, status: result.status }).toMatchObject({
      stdout: expect.stringContaining('Completed: target'),
      status: 0,
    });
    const verify = new Database(join(root, 'archon.db'), { readonly: true });
    try {
      expect(
        verify.query('SELECT id, status FROM remote_agent_isolation_environments ORDER BY id').all()
      ).toEqual([
        { id: 'legacy', status: 'active' },
        { id: 'target', status: 'destroyed' },
      ]);
    } finally {
      verify.close();
    }
  } finally {
    await removeTempTree(root);
  }
});

describe('registration base branch parsing', () => {
  it('rejects the registration flag outside project add and project set', async () => {
    const result = await captureCli([
      'version',
      '--base-branch',
      'release',
      '--json',
      '--cwd',
      repoRoot,
    ]);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      error: 'Error: --base-branch does not apply to archon version.',
    });
  });
});

describe('compiled CLI update notices', () => {
  it('shows only to a human starting or resuming a run from a compiled binary', () => {
    const run = (values: Record<string, unknown>, isBinary = true, subcommand = 'run') =>
      shouldShowUpdateNotice(isBinary, values, 'workflow', subcommand);
    expect(run({})).toBe(true);
    expect(run({}, true, 'resume')).toBe(true);
    expect(run({ quiet: true })).toBe(false);
    expect(run({ json: true })).toBe(false);
    expect(run({}, false)).toBe(false);
    expect(run({}, true, 'status')).toBe(false);
    expect(shouldShowUpdateNotice(true, {}, 'version', undefined)).toBe(false);
  });

  // The process cases: the notice reaches stderr after a failed run or resume, --json
  // keeps stdout one document, and an unanswered release check does not hold the process
  // open. A stale cache shows nothing: update-check.test.ts proves takeCachedUpdateNotice
  // ignores it.
  const cases = [
    { args: ['workflow', 'run'], notice: true, status: 1 },
    { args: ['workflow', 'resume'], notice: true, status: 1 },
    { args: ['workflow', 'run', '--json'], notice: false, status: 1 },
    { args: ['workflow', 'run'], notice: false, status: 1, stale: true, pending: true },
  ];
  for (const entry of cases) {
    it(`${entry.args.join(' ')} ${entry.pending ? 'with a pending network request' : 'with fresh cache'}`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'archon-cli-update-'));
      const preload = join(root, 'preload.ts');
      writeFileSync(
        join(root, 'update-check.json'),
        JSON.stringify({
          latestVersion: '99.0.0',
          releaseUrl: 'https://example.com/release',
          checkedAt: entry.stale ? 0 : Date.now(),
        })
      );
      writeFileSync(
        preload,
        `import { mock } from 'bun:test';
const bundledBuild = await import(${JSON.stringify(join(repoRoot, 'packages/paths/src/bundled-build.ts'))});
mock.module(${JSON.stringify(join(repoRoot, 'packages/paths/src/bundled-build.ts'))}, () => ({
  ...bundledBuild,
  BUNDLED_IS_BINARY: true, BUNDLED_VERSION: '0.11.1', BUNDLED_GIT_COMMIT: 'test', BUNDLED_WEB_DIST_SHA256: '',
}));
globalThis.fetch = () => ${entry.pending ? 'new Promise(() => {})' : "Promise.reject(new Error('Network unavailable'))"};
`
      );
      try {
        const result = spawnSync(
          process.execPath,
          ['--preload', preload, CLI_ENTRY, ...entry.args, '--cwd', join(root, 'missing')],
          {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: 5000,
            env: { ...process.env, ARCHON_HOME: root, ARCHON_TELEMETRY_DISABLED: '1' },
          }
        );
        expect({ status: result.status, stderr: result.stderr }).toMatchObject({
          status: entry.status,
        });
        expect(result.stderr.includes('Update available:')).toBe(entry.notice);
        if (entry.notice) {
          expect(result.stdout).toBe('');
        }
        if (entry.args.includes('--json')) expect(JSON.parse(result.stdout).ok).toBe(false);
      } finally {
        await removeTempTree(root);
      }
    });
  }
});

describe('receipt policies in the CLI host', () => {
  it('plugin list and remove remain reachable with an incompatible provider receipt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-protocol-recovery-'));
    const home = join(root, 'home');
    const id = 'owner/stale-provider';
    const file = receiptPath(join(home, 'plugins'), id);
    const { claudeDescriptor } = await import('@archon/providers');
    mkdirSync(join(home, 'plugins', 'installed', 'owner', 'stale-provider'), { recursive: true });
    const contents = JSON.stringify({
      schemaVersion: 1,
      id,
      manifest: {
        schemaVersion: 1,
        kind: 'provider',
        name: 'stale-provider',
        description: 'test',
        executable: 'archon-provider-claude',
      },
      tag: 'v1',
      commit: 'a'.repeat(40),
      installedAt: new Date(0).toISOString(),
      files: [{ path: 'archon-provider-claude', sha256: 'b'.repeat(64) }],
      descriptor: { ...claudeDescriptor, protocol: 1 },
    });
    writeFileSync(file, contents);
    const run = (args: string[]) =>
      captureCli(['plugin', ...args, '--cwd', root], { ARCHON_HOME: home });
    try {
      const listed = await run(['list']);
      expect(listed.status).toBe(0);
      expect(listed.stdout).toContain(`${id}  unavailable  Plugin unavailable:`);
      expect(readFileSync(file, 'utf8')).toBe(contents);
      const removed = await run(['remove', id]);
      expect(removed.status).toBe(0);
      expect(removed.stdout).toContain(`Removed the unavailable receipt of ${id}`);
      expect(existsSync(file)).toBe(false);
    } finally {
      await removeTempTree(root);
    }
  });

  // In process: the env-strip case below runs `--version` as a real process.
  it.each(['--version', '-v', '--cwd . --version'])(
    '%s works with a malformed installed receipt',
    async command => {
      const root = mkdtempSync(join(tmpdir(), 'cli-version-receipt-'));
      const home = join(root, 'home');
      const file = receiptPath(join(home, 'plugins'), 'owner/broken');
      mkdirSync(join(home, 'plugins', 'installed', 'owner', 'broken'), { recursive: true });
      writeFileSync(file, '{invalid json');
      try {
        const result = await captureCli(command.replace('.', root).split(' '), {
          ARCHON_HOME: home,
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Archon CLI v');
        expect(result.stderr).not.toContain(file);
      } finally {
        await removeTempTree(root);
      }
    }
  );

  it('keeps the target repo .env values out of output at any log level', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-cwd-env-strip-'));
    const valueA = 'planted-value-a-6362';
    const valueB = 'planted-value-b-6362';
    writeFileSync(join(root, '.env'), `STRIP_PROBE_A=${valueA}\n`);
    writeFileSync(join(root, '.env.local'), `STRIP_PROBE_B=${valueB}\n`);
    const run = (logLevel: string) => {
      const result = spawnSync(process.execPath, [CLI_ENTRY, '--version'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          ARCHON_HOME: join(root, 'home'),
          DATABASE_URL: '',
          ARCHON_TELEMETRY_DISABLED: '1',
          ARCHON_VERBOSE_BOOT: '',
          LOG_LEVEL: logLevel,
        },
      });
      // Also the process-level `--version` contract: exit 0, the version on stdout.
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Archon CLI v');
      for (const value of [valueA, valueB]) {
        expect(result.stdout).not.toContain(value);
        expect(result.stderr).not.toContain(value);
      }
      return result.stderr;
    };
    try {
      expect(run('')).toBe('');
      run('debug');
    } finally {
      await removeTempTree(root);
    }
  });

  it('reads -v before a command as --verbose, not as a version request', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-verbose-not-version-'));
    expect(spawnSync('git', ['init', '-q', '.'], { cwd: root }).status).toBe(0);
    try {
      // A process: --verbose sets the level of every logger in it.
      const result = spawnSync(process.execPath, [CLI_ENTRY, '-v', 'workflow', 'list'], {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          ARCHON_HOME: join(root, 'home'),
          DATABASE_URL: '',
          ARCHON_TELEMETRY_DISABLED: '1',
        },
      });
      // The command ran (a parse rejection exits 1) with debug logging on, which
      // only --verbose enables; commands default to warn.
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('"level":20');
      expect(`${result.stdout}${result.stderr}`).not.toContain('Archon CLI v');
    } finally {
      await removeTempTree(root);
    }
  });

  it('registers a receipt without executing its binary, then keeps and reports its workspace after removal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cli-chat-policy-'));
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const executable = join(home, 'plugins', 'archon-chat-fixture');
    const marker = join(root, 'executed');
    const file = receiptPath(join(home, 'plugins'), 'owner/chat-fixture');
    mkdirSync(join(home, 'plugins', 'installed', 'owner', 'chat-fixture'), { recursive: true });
    mkdirSync(workspace);
    mkdirSync(join(workspace, '.git'));
    writeFileSync(
      executable,
      `#!/bin/sh\necho executed > '${marker.replaceAll("'", "'\\''")}'\nexit 99\n`,
      { mode: 0o755 }
    );
    const receipt = {
      schemaVersion: 1,
      id: 'owner/chat-fixture',
      manifest: {
        schemaVersion: 1,
        kind: 'chat',
        name: 'fixture',
        description: 'Fixture',
        executable: 'archon-chat-fixture',
      },
      tag: 'v1',
      commit: 'a'.repeat(40),
      installedAt: new Date(0).toISOString(),
      files: [
        {
          path: 'archon-chat-fixture' + (process.platform === 'win32' ? '.exe' : ''),
          sha256: 'b'.repeat(64),
        },
      ],
      descriptor: {
        protocol: 'archon-chat/1',
        id: 'slack',
        displayName: 'Fixture',
        version: '1',
        capabilities: {},
        policy: { workspaceRetention: 'retain' },
      },
    };
    writeFileSync(file, JSON.stringify(receipt));
    const db = new SqliteAdapter(join(home, 'archon.db'));
    /** The stale cleanup's one project, as `--json` reports it. */
    const run = async () => {
      const result = await captureCli(
        ['isolation', 'cleanup', '--days', '7', '--json', '--cwd', repoRoot],
        { ARCHON_HOME: home }
      );
      const printed = JSON.parse(result.stdout) as {
        projects: { worktrees: unknown[]; ghostsReconciled: number; unknownPlatform: unknown[] }[];
      };
      return { status: result.status, project: printed.projects[0] };
    };
    try {
      await db.query(
        "INSERT INTO remote_agent_codebases (id, name, default_cwd) VALUES ('cb', 'fixture', $1)",
        // The checkout outlives the workspace, so removing the workspace leaves a ghost
        // record, not a gone repository.
        [root]
      );
      await db.query(
        `INSERT INTO remote_agent_isolation_environments
        (id, codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, status, created_by_platform, created_at)
        VALUES ('env', 'cb', 'thread', 'fixture', 'worktree', $1, 'fixture', 'active', 'slack', datetime('now', '-30 days'))`,
        [workspace]
      );
      const registered = await run();
      expect(registered).toMatchObject({
        status: 0,
        project: { worktrees: [], ghostsReconciled: 0, unknownPlatform: [] },
      });
      expect(existsSync(marker)).toBe(false);
      receipt.descriptor.id = 'matrix-chat';
      writeFileSync(file, JSON.stringify(receipt));
      await db.query(
        "UPDATE remote_agent_isolation_environments SET created_by_platform = 'matrix-chat' WHERE id = 'env'",
        []
      );
      const installed = await run();
      expect(installed).toMatchObject({
        status: 0,
        project: { worktrees: [], unknownPlatform: [] },
      });
      await import('node:fs/promises').then(fs => fs.unlink(file));
      await removeTempTree(workspace);
      const removed = await run();
      expect(removed).toMatchObject({
        status: 0,
        project: {
          ghostsReconciled: 0,
          unknownPlatform: [
            { reason: expect.stringContaining("platform 'matrix-chat' is not registered") },
          ],
        },
      });
      expect(
        (
          await db.query<{ status: string }>(
            "SELECT status FROM remote_agent_isolation_environments WHERE id = 'env'",
            []
          )
        ).rows[0]?.status
      ).toBe('active');
      expect(existsSync(marker)).toBe(false);
    } finally {
      await db.close();
      await removeTempTree(root);
    }
  });
});

describe('fatal process errors in a release binary', () => {
  it.each(['unhandledRejection', 'uncaughtException'] as const)(
    '%s flushes telemetry and exits 1',
    async event => {
      const root = mkdtempSync(join(tmpdir(), 'archon-cli-fatal-error-'));
      const preload = join(root, 'preload.ts');
      writeFileSync(
        preload,
        `
import { mock } from 'bun:test';
const bundledPath = ${JSON.stringify(join(repoRoot, 'packages/paths/src/bundled-build.ts'))};
const bundled = await import(bundledPath);
mock.module(bundledPath, () => ({ ...bundled, BUNDLED_IS_BINARY: true }));
const telemetryPath = ${JSON.stringify(join(repoRoot, 'packages/paths/src/telemetry-transport.ts'))};
const telemetry = await import(telemetryPath);
mock.module(telemetryPath, () => ({
  ...telemetry,
  shutdownTelemetry: async () => { await Bun.sleep(1); console.log('telemetry flushed'); },
}));
mock.module('@archon/core/providers/register-host-providers', () => ({ registerHostProviders: async () => {} }));
mock.module(${JSON.stringify(join(repoRoot, 'packages/cli/src/commands/ai.ts'))}, () => ({
  aiTierListCommand: () => {
    const error = new Error('engine bug');
    ${event === 'unhandledRejection' ? 'void Promise.reject(error);' : 'setTimeout(() => { throw error; }, 0);'}
    // Pending for good: only the fatal handler can end this process.
    return new Promise(() => { setInterval(() => {}, 1000); });
  },
}));
`
      );
      try {
        const result = spawnSync(
          process.execPath,
          ['--no-env-file', '--preload', preload, CLI_ENTRY, 'ai', 'tier', 'list'],
          {
            cwd: repoRoot,
            encoding: 'utf8',
            timeout: testTimeout(10_000),
            env: { ...process.env, ARCHON_HOME: root, ARCHON_TELEMETRY_DISABLED: '1' },
          }
        );
        expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 1 });
        expect(result.stdout).toContain('telemetry flushed');
      } finally {
        await removeTempTree(root);
      }
    }
  );
});

describe('setup provider selection dispatch', () => {
  const cases = [
    { name: 'flag precedence', args: ['--providers', 'codex'], env: 'claude', selected: ['codex'] },
    { name: 'environment', args: [], env: ' codex, pi ', selected: ['codex', 'pi'] },
    { name: 'invalid environment', args: [], env: 'codex,unknown', selected: null },
  ];
  for (const entry of cases) {
    it(`forwards ${entry.name} through setup validation without prompting`, async () => {
      const root = mkdtempSync(join(tmpdir(), 'archon-setup-dispatch-'));
      const cwd = join(root, 'repo');
      mkdirSync(cwd);
      // Stands in for the wizard: runs the real provider selection with a prompt that counts.
      let dispatched: Record<string, unknown> | undefined;
      const setup = spyOn(setupModule, 'setupCommand').mockImplementation(async options => {
        let prompts = 0;
        const installs: string[] = [];
        try {
          const selected = await selectSetupProviders(
            options.providers,
            async ids => {
              installs.push(...ids);
            },
            async () => {
              prompts++;
              return ['claude'];
            }
          );
          dispatched = { providers: options.providers, selected, installs, prompts };
          return 0;
        } catch (error) {
          dispatched = { error: (error as Error).message, installs, prompts };
          return 1;
        }
      });
      try {
        const env = {
          HOME: root,
          USERPROFILE: root,
          ARCHON_HOME: root,
          CODEX_HOME: join(root, 'codex'),
          CLAUDE_CONFIG_DIR: join(root, 'claude'),
          PI_CODING_AGENT_DIR: join(root, 'pi'),
          ARCHON_PROVIDERS: entry.env,
          WORKFLOW_ID: '',
        };
        const result = await captureCli(['setup', ...entry.args, '--cwd', cwd], env);
        expect({ status: result.status, stderr: result.stderr }).toMatchObject({
          status: entry.selected === null ? 1 : 0,
        });
        expect(dispatched).toMatchObject({ prompts: 0 });
        if (entry.selected === null) {
          expect(dispatched).toMatchObject({
            installs: [],
            error: expect.stringContaining("Unknown maintained provider 'unknown'"),
          });
        } else {
          expect(dispatched).toMatchObject({
            providers: entry.selected,
            selected: entry.selected,
            installs: entry.selected,
          });
        }
      } finally {
        setup.mockRestore();
        await removeTempTree(root);
      }
    });
  }

  // A process: the boot captures inheritedEnv before loadCliEnv applies the home .env,
  // and setup receives both. The cases above hand runCli the two envs themselves.
  it('hands setup the shell environment beside the one the home env file loaded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'archon-setup-env-'));
    const cwd = join(root, 'repo');
    mkdirSync(cwd);
    const preload = join(root, 'preload.ts');
    writeFileSync(join(root, '.env'), 'GITHUB_TOKEN=file-token\n');
    writeFileSync(
      preload,
      `import { mock } from 'bun:test';
mock.module(${JSON.stringify(join(repoRoot, 'packages/cli/src/commands/setup.ts'))}, () => ({
  setupCommand: async options => {
    console.log(JSON.stringify({ inheritedToken: options.inheritedEnv?.GITHUB_TOKEN, effectiveToken: process.env.GITHUB_TOKEN }));
    return 0;
  },
}));
`
    );
    try {
      const result = spawnSync(
        process.execPath,
        ['--no-env-file', '--preload', preload, CLI_ENTRY, 'setup', '--providers=', '--cwd', cwd],
        {
          cwd,
          encoding: 'utf8',
          timeout: testTimeout(10_000),
          env: {
            ...process.env,
            HOME: root,
            USERPROFILE: root,
            ARCHON_HOME: root,
            ARCHON_TELEMETRY_DISABLED: '1',
            GITHUB_TOKEN: 'shell-token',
            WORKFLOW_ID: '',
          },
        }
      );
      expect(result.status, result.stderr).toBe(0);
      const line = result.stdout.split('\n').find(entry => entry.startsWith('{'));
      expect(JSON.parse(line ?? '')).toEqual({
        inheritedToken: 'shell-token',
        effectiveToken: 'file-token',
      });
    } finally {
      await removeTempTree(root);
    }
  });
});

// An operator validates a staged pack before installing it. The source's own workflows are
// what is reported: its broken one with its diagnostic, its script found in the source, and
// never the project's or the home's workflows in its place. Other commands refuse the flag.
it('validate workflows --workflow-source reports the source and only its workflows', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-validate-source-'));
  const repo = join(root, 'repo');
  const source = join(root, 'source');
  const home = join(root, 'home');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  mkdirSync(join(source, '.archon', 'workflows', 'staged'), { recursive: true });
  mkdirSync(join(source, '.archon', 'scripts'), { recursive: true });
  mkdirSync(join(home, 'workflows'), { recursive: true });
  mkdirSync(join(home, 'archon.db'), { recursive: true });
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
  writeFileSync(
    join(repo, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n'
  );
  writeFileSync(
    join(repo, '.archon', 'workflows', 'clean.yaml'),
    'name: clean\ndescription: Clean\nnodes:\n  - id: probe\n    bash: echo probe\n'
  );
  writeFileSync(
    join(home, 'workflows', 'home-only.yaml'),
    'name: home-only\ndescription: Home\nnodes:\n  - id: probe\n    bash: echo probe\n'
  );
  writeFileSync(
    join(source, '.archon', 'workflows', 'staged', 'broken.yaml'),
    'name: broken\ndescription: Broken\nnodes:\n  - id: probe\n    bash: echo\n    prompt: hi\n'
  );
  writeFileSync(
    join(source, '.archon', 'workflows', 'staged', 'scripted.yaml'),
    'name: scripted\ndescription: Scripted\nnodes:\n  - id: probe\n    script: probe\n    runtime: bun\n'
  );
  writeFileSync(join(source, '.archon', 'scripts', 'probe.ts'), 'console.log("probe");\n');
  writeFileSync(
    join(source, '.archon', 'workflows', 'staged', 'again.yaml'),
    'name: again\ndescription: Starts itself\nnodes:\n  - id: rerun\n    workflow: again\n'
  );
  const cli = (args: string[]) =>
    captureCli([...args, '--workflow-source', source, '--json', '--cwd', repo], {
      ARCHON_HOME: home,
    });
  try {
    const result = await cli(['validate', 'workflows']);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    const report = JSON.parse(result.stdout) as {
      source: string;
      results: {
        workflowName: string;
        valid: boolean;
        issues: { field: string; message: string }[];
      }[];
    };
    expect(report.source).toBe(source);
    expect(report.results.map(r => r.workflowName).sort()).toEqual(['again', 'broken', 'scripted']);
    const again = report.results.find(r => r.workflowName === 'again');
    expect(again?.issues).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: "starts itself through workflow: 'again' -> 'again'",
      })
    );
    const broken = report.results.find(r => r.workflowName === 'broken');
    expect(broken?.issues.map(i => i.field)).toEqual(['validation_error']);
    expect(report.results.find(r => r.workflowName === 'scripted')?.valid).toBe(true);

    const named = await cli(['validate', 'workflows', 'home-only']);
    expect(named.status, named.stdout + named.stderr).toBe(2);

    const refused = await cli(['validate', 'commands']);
    expect(refused.status, refused.stdout + refused.stderr).toBe(1);
  } finally {
    await removeTempTree(root);
  }
});

// `archon update` in Docker runs it there: the image's own folder is no project. What a
// project supplies is then named and left open; what fails in every project still fails.
it('validate --all outside every project fails only on what no project can supply', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-validate-home-'));
  const home = join(root, 'home');
  const folder = join(root, 'folder');
  const pack = join(root, 'kit');
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const flow = (name: string, nodes: string): string =>
    `name: ${name}\ndescription: d\nnodes:\n${nodes}`;
  mkdirSync(folder);
  write(
    join(pack, 'archon-plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'kit',
      owner: 'acme',
      description: 'd',
      entrypoints: { spend: 'spend/spend.yaml' },
    })
  );
  write(join(pack, '.pack', 'pack.yaml'), 'inputs:\n  max_usd:\n    required: true\n');
  write(join(pack, 'spend', 'spend.yaml'), flow('spend', '  - id: a\n    bash: "true"\n'));
  write(
    join(home, 'workflows', 'team.yaml'),
    flow(
      'team',
      '  - id: ask\n    command: team-task\n  - id: run\n    script: team-script\n    runtime: bun\n'
    )
  );
  const broken = join(home, 'workflows', 'broken.yaml');
  write(broken, flow('broken', '  - id: a\n    bash: "true"\n    prompt: hi\n'));
  const validate = async () => {
    const args = ['validate', 'workflows', '--all', '--json', '--cwd', folder];
    const { status, stdout, stderr } = await captureCli(args, {
      ARCHON_HOME: home,
      DEFAULT_AI_ASSISTANT: 'claude',
    });
    const { results } = JSON.parse(stdout) as {
      results: {
        workflowName: string;
        valid: boolean;
        issues: { level: string; field: string; message: string }[];
      }[];
    };
    return { status, results, stderr };
  };
  try {
    const added = await captureCli(['plugin', 'add', pack], { ARCHON_HOME: home });
    expect(added.status, added.stdout + added.stderr).toBe(0);

    const failed = await validate();
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.results.filter(r => !r.valid).map(r => r.workflowName)).toEqual(['broken']);

    rmSync(broken);
    const passed = await validate();
    expect(passed.status, JSON.stringify(passed.results)).toBe(0);
    const unchecked = passed.results.flatMap(r => r.issues).filter(i => i.level === 'info');
    for (const name of ['team-task', 'team-script', 'kit'])
      expect(
        unchecked.filter(i => i.message.includes(`'${name}'`) || i.message.includes(`.${name}'`))
      ).toHaveLength(1);
  } finally {
    await removeTempTree(root);
  }
});

// A personal default does not reach a node that names no provider: the install's default
// decides. A dry run refuses the model bindings the run refuses; validate warns about a
// provider that is not installed. The combinations are tested at the rule (run-preflight).
it('validate and dry run resolve providers as a run does, and refuse what it refuses', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-install-default-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  mkdirSync(home);
  const configure = (assistant: string) =>
    writeFileSync(
      join(repo, '.archon', 'config.yaml'),
      `${assistant}aliases:\n  '@gone': { provider: retired, model: m }\ndefaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n`
    );
  for (const [name, model] of [
    ['bare', ''],
    ['uninstalled', "    model: '@gone'\n"],
  ])
    writeFileSync(
      join(repo, '.archon', 'workflows', `${name}.yaml`),
      `name: ${name}\ndescription: Probe\nnodes:\n  - id: ask\n    prompt: hi\n${model}`
    );
  configure('');
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'workflows'],
  ])
    expect(spawnSync('git', args, { cwd: repo }).status).toBe(0);
  const cli = (...args: string[]) =>
    captureCli([...args, '--cwd', repo], {
      ARCHON_HOME: home,
      ARCHON_USER_ID: 'default-user',
      DATABASE_URL: '',
      DEFAULT_AI_ASSISTANT: '',
    });
  const validate = (name = 'bare') => cli('validate', 'workflows', name, '--json');
  const dryRun = (name = 'bare') =>
    cli('workflow', 'dry-run', name, '--message', 'hi', '--default-stubs', '--json');
  const expectRefused = ({ status, stdout, stderr }: Awaited<ReturnType<typeof cli>>) => {
    expect(status, stdout + stderr).toBe(1);
    // Parsed, because JSON escapes the backslashes of a Windows path. A dry run refuses in
    // `error`, validate in the node's issue.
    const { error, results } = JSON.parse(stdout);
    expect(error ?? results[0].issues[0].message).toBe(
      `No default provider: set 'defaultAssistant' in ${join(home, 'config.yaml')} or run archon setup`
    );
  };
  try {
    expectRefused(await dryRun());
    expect((await cli('ai', 'default', 'codex', '--scope', 'user')).status).toBe(0);
    expectRefused(await validate());
    expectRefused(await dryRun());

    configure('assistant: claude\n');
    expect((await validate()).status).toBe(0);
    const traced = await dryRun();
    expect(traced.status, traced.stderr).toBe(0);
    expect(JSON.parse(traced.stdout).trace[0].resolution.provider).toBe('claude');

    // A provider that is not installed: validate warns, the dry run refuses as the run does.
    const warned = await validate('uninstalled');
    expect(warned.status, warned.stdout + warned.stderr).toBe(0);
    expect(warned.stdout).toContain("Unknown provider: 'retired'");
    const refused = await dryRun('uninstalled');
    expect(refused.status).toBe(1);
    expect(refused.stdout + refused.stderr).toContain("Unknown provider: 'retired'");
  } finally {
    await removeTempTree(root);
  }
});

// Validate and dry run answer for the CLI user's stored preferences, as a run does: a
// user-scope alias resolves, and one that cannot be used is refused with the fix. One pass
// through the CLI: which preferences refuse what is tested on the rule itself.
it('validate and dry run use the CLI user AI preferences and refuse unusable ones', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-validate-prefs-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const workflows = join(repo, '.archon', 'workflows');
  mkdirSync(workflows, { recursive: true });
  mkdirSync(home);
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
  writeFileSync(
    join(repo, '.archon', 'config.yaml'),
    'assistant: claude\ndefaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n'
  );
  writeFileSync(
    join(workflows, 'aliased.yaml'),
    "name: aliased\ndescription: Probe\nnodes:\n  - id: ask\n    prompt: hi\n    model: '@reviewer'\n"
  );
  const git = (...args: string[]) =>
    expect(
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo }).status
    ).toBe(0);
  git('add', '.');
  git('commit', '-qm', 'workflows');
  const cli = (args: string[]) =>
    captureCli([...args, '--cwd', repo], {
      ARCHON_HOME: home,
      ARCHON_USER_ID: 'prefs-user',
      DATABASE_URL: '',
    });
  const validate = () => cli(['validate', 'workflows', 'aliased', '--json']);
  const dryRun = () =>
    cli(['workflow', 'dry-run', 'aliased', '--message', 'hi', '--default-stubs']);
  try {
    const set = await cli(['ai', 'alias', 'set', '@reviewer', 'claude', 'opus', '--scope', 'user']);
    for (const result of [set, await validate(), await dryRun()])
      expect(result.status, result.stdout + result.stderr).toBe(0);

    const db = new Database(join(home, 'archon.db'));
    db.run('UPDATE remote_agent_user_ai_prefs SET aliases = ?', [
      JSON.stringify({ '@reviewer': { provider: 'retired-provider', model: 'm' } }),
    ]);
    db.close();
    for (const { status, stdout, stderr } of [await validate(), await dryRun()]) {
      expect(status, stdout + stderr).toBe(1);
      expect(stdout + stderr).toContain('archon ai alias set @reviewer');
      expect(stdout + stderr).not.toContain('retired-provider');
    }
  } finally {
    await removeTempTree(root);
  }
});

// Programs that wrap the CLI choose their own identity; one with none is refused, as the
// start must record whom it runs as.
it('a run starts for a user name seen for the first time or before, and not for none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-wrapper-identity-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  mkdirSync(home);
  writeFileSync(
    join(repo, '.archon', 'workflows', 'probe.yaml'),
    // Reads only, so the second start does not queue behind the first in the checkout.
    'name: probe\ndescription: Probe\nmutates_checkout: false\nnodes:\n  - id: probe\n    bash: echo probe\n'
  );
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'workflow'],
  ])
    expect(spawnSync('git', args, { cwd: repo }).status).toBe(0);
  const env = { ARCHON_HOME: home, USER: '', USERNAME: '', DATABASE_URL: '' };
  // The start is recorded and handed off; the run's own execution is not this case's subject.
  const handOff = spyOn(spawnAdmittedModule, 'spawnAdmitted').mockResolvedValue({
    pid: process.pid,
  });
  try {
    const added = await captureCli(['project', 'add', '--path', repo, '--name', 'probe'], env);
    expect(added.status, added.stdout + added.stderr).toBe(0);
    const start = (name: string) =>
      captureCli(
        [
          ...['workflow', 'run', '--workflow', 'probe', '--project', 'probe', '--message', 'hi'],
          ...['--no-worktree', '--no-follow', '--cwd', repo],
        ],
        { ...env, ARCHON_USER_ID: name }
      );
    for (const name of ['new-wrapper', 'new-wrapper']) {
      const result = await start(name);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    const unnamed = await start('');
    expect(unnamed.status).toBe(1);
    expect(unnamed.stderr).toContain('Could not determine your CLI identity');
    expect(handOff).toHaveBeenCalledTimes(2);
    const db = new Database(join(home, 'archon.db'));
    const runs = db
      .query<{ name: string | null }, []>(
        `SELECT i.platform_user_id AS name FROM remote_agent_workflow_runs r
         LEFT JOIN remote_agent_user_identities i ON i.user_id = r.user_id ORDER BY r.rowid`
      )
      .all();
    const users = db.query('SELECT id FROM remote_agent_users').all();
    db.close();
    expect(runs).toEqual([{ name: 'new-wrapper' }, { name: 'new-wrapper' }]);
    expect(users).toHaveLength(1);
  } finally {
    handOff.mockRestore();
    await removeTempTree(root);
  }
});

it('a file-store start is refused when its user record cannot be read', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-file-store-user-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(home, 'config.yaml'), 'store: files\n');
  writeFileSync(
    join(repo, '.archon', 'workflows', 'probe.yaml'),
    'name: probe\ndescription: Probe\nmutates_checkout: false\nnodes:\n  - id: probe\n    bash: echo probe\n'
  );
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'workflow'],
  ])
    expect(spawnSync('git', args, { cwd: repo }).status).toBe(0);
  const cli = (...args: string[]) =>
    captureCli([...args, '--cwd', repo], {
      ARCHON_HOME: home,
      ARCHON_USER_ID: 'file-user',
      DATABASE_URL: '',
    });
  const start = (...flags: string[]) =>
    cli('workflow', 'run', '--workflow', 'probe', '--project', 'probe', '--no-follow', ...flags);
  const runs = async () =>
    (JSON.parse((await cli('workflow', 'runs', '--json')).stdout) as { runs: unknown[] }).runs
      .length;
  // The start is recorded and handed off; the run's own execution is not this case's subject.
  const handOff = spyOn(spawnAdmittedModule, 'spawnAdmitted').mockResolvedValue({
    pid: process.pid,
  });
  try {
    const added = await cli('project', 'add', '--path', repo, '--name', 'probe');
    expect(added.status, added.stdout + added.stderr).toBe(0);
    const started = await start();
    expect(started.status, started.stdout + started.stderr).toBe(0);
    expect(await runs()).toBe(1);

    writeFileSync(join(home, 'store', 'host', 'users.json'), 'privatedetail');
    const refused = await start();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('archon doctor');
    const json = await start('--json');
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual({ ok: false, error: expect.any(String) });
    expect(refused.stderr + json.stdout).not.toContain('privatedetail');
    expect(handOff).toHaveBeenCalledTimes(1);
    expect(await runs()).toBe(1);
  } finally {
    handOff.mockRestore();
    await removeTempTree(root);
  }
});

// The route resolves cwd to the Git root before validate runs, and a named workflow
// filters results; neither may hide a plugin manifest's unknown keys.
it('validate names unknown keys in the manifest of the plugin directory it runs in', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-validate-manifest-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const plugin = join(repo, 'packs', 'probe');
  mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
  mkdirSync(plugin, { recursive: true });
  mkdirSync(join(home, 'archon.db'), { recursive: true });
  expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
  writeFileSync(
    join(repo, '.archon', 'config.yaml'),
    'defaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n'
  );
  writeFileSync(
    join(repo, '.archon', 'workflows', 'probe.yaml'),
    'name: probe\ndescription: Probe\nnodes:\n  - id: probe\n    bash: echo probe\n'
  );
  writeFileSync(
    join(plugin, 'archon-plugin.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'workflow-pack',
      name: 'probe-kit',
      description: 'Probe pack',
      entrypoints: { probe: 'probe/probe.yaml' },
      skils: [],
      compatibility: { archon: '>=0.1.0', min: 1 },
    })
  );
  try {
    const result = await captureCli(['validate', 'workflows', 'probe', '--json', '--cwd', plugin], {
      ARCHON_HOME: home,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const { results } = JSON.parse(result.stdout) as {
      results: { workflowName: string; issues: { field: string; message: string }[] }[];
    };
    expect(results.map(r => r.workflowName).sort()).toEqual(['archon-plugin.json', 'probe']);
    expect(
      results.find(r => r.workflowName === 'archon-plugin.json')?.issues.map(i => i.message)
    ).toEqual(["unknown key 'skils' is ignored", "unknown key 'compatibility.min' is ignored"]);
  } finally {
    await removeTempTree(root);
  }
});

// A binding to a workflow its pack's manifest does not list is refused the same way from
// every directory of a project, once, beside the project's other errors, and from an
// explicit source, whatever the checkout's own manifest lists.
it('validate refuses an unlisted pack binding from any directory, once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'archon-pack-binding-'));
  const flow = (name: string) =>
    `name: ${name}\ndescription: d\nnodes:\n  - id: a\n    bash: "true"\n`;
  /** A pack `name` at `dir` holding plan and triage, listing `listed`, bound to triage. */
  const pack = (dir: string, name: string, listed: string[]) => {
    for (const workflow of ['plan', 'triage']) {
      mkdirSync(join(dir, workflow), { recursive: true });
      writeFileSync(join(dir, workflow, `${workflow}.yaml`), flow(workflow));
    }
    mkdirSync(join(dir, '.pack'), { recursive: true });
    writeFileSync(
      join(dir, '.pack', 'pack.yaml'),
      'bindings:\n  sweep:\n    workflow: triage\n    resource: s\n    overlap: queue\n'
    );
    writeFileSync(
      join(dir, 'archon-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'workflow-pack',
        name,
        description: 'd',
        entrypoints: Object.fromEntries(listed.map(w => [w, `${w}/${w}.yaml`])),
      })
    );
  };
  const repo = (dir: string) => {
    mkdirSync(join(dir, '.archon', 'workflows'), { recursive: true });
    expect(spawnSync('git', ['init', '-q', dir]).status).toBe(0);
    writeFileSync(
      join(dir, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n'
    );
  };
  // A project with a broken workflow, a pack under .archon/workflows, and a plugin folder
  // discovery does not read; a checkout whose own manifest lists triage; and a source pack.
  const project = join(root, 'project');
  repo(project);
  writeFileSync(join(project, '.archon', 'workflows', 'bad.yaml'), 'name: bad\n');
  const nested = join(project, '.archon', 'workflows', 'factory');
  pack(nested, 'factory', ['plan']);
  pack(join(project, 'plugins', 'kit'), 'kit', ['plan']);
  // A pack none of whose workflows loads is still checked; one whose manifest cannot be read
  // is reported, once.
  const empty = join(project, '.archon', 'workflows', 'empty');
  pack(empty, 'empty', ['plan']);
  writeFileSync(join(empty, 'plan', 'plan.yaml'), 'name: [unclosed\n');
  writeFileSync(join(empty, 'triage', 'triage.yaml'), 'name: [unclosed\n');
  const broken = join(project, '.archon', 'workflows', 'broken');
  pack(broken, 'broken', ['plan']);
  writeFileSync(join(broken, 'archon-plugin.json'), '{unclosed');
  const checkout = join(root, 'checkout');
  repo(checkout);
  pack(checkout, 'factory', ['plan', 'triage']);
  const source = join(root, 'source');
  pack(source, 'factory', ['plan']);
  const validate = async (cwd: string, args: string[] = []) => {
    const result = await captureCli(['validate', 'workflows', ...args, '--json', '--cwd', cwd], {
      ARCHON_HOME: join(root, 'home'),
    });
    expect(result.status, `${cwd}: ${result.stdout}${result.stderr}`).toBe(1);
    const { results } = JSON.parse(result.stdout) as {
      results: { workflowName: string; valid: boolean; issues: { field: string }[] }[];
    };
    const refusals = (pack: string) =>
      results
        .filter(r => r.workflowName === `${pack}: .pack/pack.yaml`)
        .flatMap(r => r.issues.filter(i => i.field === 'pack_bindings'));
    return { results, refusals };
  };
  try {
    for (const cwd of [
      project,
      nested,
      join(nested, 'plan'),
      join(project, 'plugins', 'kit', 'plan'),
    ]) {
      const { results, refusals } = await validate(cwd);
      expect(refusals('factory')).toHaveLength(1);
      expect(refusals('empty')).toHaveLength(1);
      expect(refusals('broken')).toHaveLength(1);
      expect(results.some(r => r.workflowName === 'bad' && !r.valid)).toBe(true);
      if (cwd.includes('plugins')) expect(refusals('kit')).toHaveLength(1);
    }
    // A workflow name keeps the pack's result.
    expect((await validate(project, ['plan'])).refusals('factory')).toHaveLength(1);
    // The explicit source's manifest decides, not the checkout's.
    expect(
      (await validate(checkout, ['--workflow-source', source])).refusals('factory')
    ).toHaveLength(1);
  } finally {
    await removeTempTree(root);
  }
});

it.each([true, false])(
  'file-only commands inspect local files without a registry (Git: %s)',
  async initGit => {
    const root = mkdtempSync(join(tmpdir(), 'archon-file-only-'));
    const repo = join(root, 'repo');
    const home = join(root, 'home');
    mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
    mkdirSync(join(repo, '.archon', 'commands'), { recursive: true });
    mkdirSync(join(home, 'archon.db'), { recursive: true });
    if (initGit) expect(spawnSync('git', ['init', '-q', repo]).status).toBe(0);
    // Inside Git, invoke from a child directory: discovery must fall back to the Git root.
    const cwd = initGit ? join(repo, 'deep') : repo;
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(repo, '.archon', 'workflows', 'fixtures'), { recursive: true });
    writeFileSync(
      join(repo, '.archon', 'workflows', 'fixtures', 'probe.stubs.yaml'),
      'fixture:\n  expect: completed\nprobe: stub\n'
    );
    writeFileSync(
      join(repo, '.archon', 'config.yaml'),
      'defaults:\n  loadDefaultCommands: false\n  loadDefaultWorkflows: false\n'
    );
    writeFileSync(
      join(repo, '.archon', 'workflows', 'probe.yaml'),
      'name: probe\ndescription: File-only probe\nnodes:\n  - id: probe\n    bash: echo probe\n'
    );
    writeFileSync(join(repo, '.archon', 'commands', 'probe.md'), 'Run the probe.\n');
    try {
      for (const args of [
        ...(initGit
          ? [
              ['workflow', 'list'],
              ['validate', 'workflows'],
              ['validate', 'commands'],
            ]
          : []),
        ['workflow', 'test', 'probe'],
      ]) {
        const result = await captureCli([...args, '--cwd', cwd], { ARCHON_HOME: home });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain('probe');
      }
    } finally {
      await removeTempTree(root);
    }
  }
);

describe('cli entry boot order', () => {
  it('imports the env boot module first, so a source CLI checks its checkout before anything reads env', async () => {
    // scanImports does not accept a shebang line.
    const source = (await Bun.file(join(import.meta.dir, 'cli.ts')).text()).replace(
      /^#!.*\r?\n/,
      ''
    );
    const [first] = new Bun.Transpiler({ loader: 'ts' }).scanImports(source);
    expect(first?.path).toBe('@archon/paths/strip-cwd-env-boot');
  });
});
