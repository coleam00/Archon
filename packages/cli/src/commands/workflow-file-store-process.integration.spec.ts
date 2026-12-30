// @archon-test-isolated
// @archon-test-scheduled
// Scheduled: every case starts the CLI as a process, its subject, and together they take over 10 s.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { CliTestScope } from '../test-support/cli-test-scope';
import {
  isolatedCheckout,
  listRuns,
  until,
  withoutClaudeLogin,
} from '../test-support/file-store-scratch';
import { getArchonConfigPath, getLogLevel, setLogLevel } from '@archon/paths';
import { clearPlatformPolicies } from '@archon/core/platforms/registry';

// The file store where the CLI process is the subject: cli.ts store routing and startup
// refusals, a followed run's transcript and exit code, a detached executor, and nodes that
// start a nested CLI. The store
// behaviour itself is proven in process in workflow-file-store.integration.spec.ts.
const scopes: CliTestScope[] = [];
let originalEnv: NodeJS.ProcessEnv;
let originalLogLevel: ReturnType<typeof getLogLevel>;
beforeEach(() => {
  originalEnv = { ...process.env };
  originalLogLevel = getLogLevel();
});
afterEach(closeFixtures);
async function closeFixtures(): Promise<void> {
  const errors: unknown[] = [];
  try {
    for (const scope of scopes.splice(0)) {
      try {
        await scope.close();
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    process.env = originalEnv;
    setLogLevel(originalLogLevel);
    clearPlatformPolicies();
  }
  if (errors.length > 0) throw new AggregateError(errors, 'CLI fixture cleanup failed');
}

const repo = join(import.meta.dir, '../../../..');
interface Fixture {
  scope: CliTestScope;
  root: string;
  project: string;
  home: string;
  entry: string;
  trap: string;
  /** The pid of every process that ran `entry`: the CLIs started here and their executors. */
  loaded: string;
  env: NodeJS.ProcessEnv;
}
function fixture(
  config = 'store: files\n',
  nativeStatus?: 'usable' | 'not_connected' | 'real'
): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cli-file-store-')));
  const scope = new CliTestScope(root);
  scopes.push(scope);
  const project = join(root, 'project'),
    home = join(root, 'home'),
    entry = join(root, 'entry.ts'),
    trap = join(root, 'sql-opens'),
    loaded = join(root, 'loaded');
  mkdirSync(join(project, '.archon/workflows'), { recursive: true });
  mkdirSync(home);
  writeFileSync(getArchonConfigPath(home), config);
  writeFileSync(
    join(project, '.archon/workflows/portable.yaml'),
    `name: portable
description: file-backed lifecycle
worktree:
  enabled: false
nodes:
  - id: before
    bash: echo executed >> before-count; echo before
  - id: review
    depends_on: [before]
    wait:
      attention: Approve?
      form: approval
  - id: after
    depends_on: [review]
    bash: echo finished > result.txt
`
  );
  const src = (path: string): string => JSON.stringify(join(repo, path));
  writeFileSync(
    entry,
    `import {mock} from 'bun:test';
import {appendFileSync} from 'node:fs';
const {reenterCliThrough}=await import(${src('packages/cli/src/test-support/reenter-cli.ts')});
await reenterCliThrough(import.meta.path);
appendFileSync(${JSON.stringify(loaded)}, process.pid + String.fromCharCode(10));
const childProcess = await import('node:child_process');
const spawn = childProcess.spawn;
// Detached owners and bash nodes lead separate process groups; teardown needs both.
mock.module('node:child_process', () => ({...childProcess, spawn: (...args) => {
  const child = spawn(...args);
  if (args[2]?.detached && child.pid) appendFileSync(${JSON.stringify(scope.detachedPids)}, child.pid + String.fromCharCode(10));
  return child;
}}));
const fail=() => {appendFileSync(${JSON.stringify(trap)},'open\\n');throw new Error('SQL open trap');};
const connection=await import(${src('packages/core/src/db/connection.ts')});
mock.module(${src('packages/core/src/db/connection.ts')},()=>({...connection,getDatabase:fail,getDialect:fail,pool:{query:fail,connect:fail}}));
${
  nativeStatus
    ? `const {ClaudeProvider}=await import(${src('packages/providers/src/claude/provider.ts')});
${nativeStatus === 'real' ? '' : `ClaudeProvider.prototype.checkCredential=async()=>({state:${JSON.stringify(nativeStatus)},source:'native'});`}
const {registerBuiltinProviders}=await import(${src('packages/providers/src/in-process.ts')});
mock.module(${src('packages/core/src/providers/register-host-providers.ts')},()=>({registerHostProviders:async()=>registerBuiltinProviders()}));`
    : ''
}
await import(${src('packages/cli/src/cli.ts')});`
  );
  const env = {
    ...process.env,
    ARCHON_HOME: home,
    DATABASE_URL: '',
    GITHUB_APP_CLIENT_ID: '',
    TOKEN_ENCRYPTION_KEY: '',
    ARCHON_USER_ID: 'file-operator',
    ARCHON_TELEMETRY_DISABLED: '1',
    LOG_LEVEL: 'silent',
    WORKFLOW_ID: '',
    ARCHON_NODE_EXECUTION: '',
  };
  return { scope, root, project, home, entry, trap, loaded, env };
}
async function cli(
  f: ReturnType<typeof fixture>,
  args: string[],
  env = f.env,
  input = '',
  launchCwd = f.project
): Promise<{ output: string; error: string; code: number }> {
  return f.scope.run([process.execPath, f.entry, ...args], launchCwd, env, input);
}
/** `project add` of the fixture's project as `project`, a folder unless `folder` is false. */
async function registerProject(f: Fixture, folder = true): Promise<void> {
  const args = ['project', 'add', '--path', f.project, '--name', 'project'];
  const added = await cli(f, folder ? [...args, '--folder'] : args);
  expect(added, added.output + added.error).toMatchObject({ code: 0 });
}
/** `workflow run --workflow <name> --project project --no-worktree [args]`, followed. */
const runArgs = (name: string, ...args: string[]): string[] => [
  'workflow',
  'run',
  '--workflow',
  name,
  '--project',
  'project',
  '--no-worktree',
  ...args,
];

test('a start refuses per-user GitHub under files, and a followed run prints its transcript to the gate', async () => {
  const f = fixture();
  await registerProject(f);
  f.env.GITHUB_APP_ID = '123';
  f.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  f.env.GITHUB_TOKEN = '';
  f.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  // Per-user GitHub needs stored user tokens, so files refuse it rather than run unscrubbed.
  const perUser = await cli(f, runArgs('portable'));
  expect(perUser.code).toBe(1);
  expect(perUser.output + perUser.error).toContain('per-user GitHub');
  expect(perUser.output + perUser.error).toContain('store: database');
  expect(existsSync(join(f.project, 'before-count'))).toBe(false);
  // The GitHub App alone still initializes for file-backed runs.
  f.env.TOKEN_ENCRYPTION_KEY = '';
  const started = await cli(f, runArgs('portable'));
  expect(started.error).not.toContain('SQL open trap');
  // Followed to its pause, the run exits 0, its transcript read from the file store.
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  expect(started.output).toContain('[before] Started\n');
  expect(started.output).toMatch(/\[before\] Completed \(\d/);
  expect(started.error).toContain('needs attention: Approve?');
  expect((await listRuns(f, false)).map(run => run.status)).toEqual(['paused']);
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);

test('isolated Claude CLI checks the worktree after the launch checkout (detached)', async () => {
  // The detached executor, not the start, refuses in the worktree: the start exits 0 and the
  // run fails before any node.
  const f = fixture(
    'store: files\ndefaultAssistant: claude\nassistants:\n  claude:\n    settingSources: [project]\n',
    'real'
  );
  const git = (...args: string[]): void => {
    const result = Bun.spawnSync(['git', ...args], {
      cwd: f.project,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  };
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', f.project);
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  // The launch checkout's login is gitignored, so the worktree has none.
  writeFileSync(join(f.project, '.gitignore'), '.claude/\n');
  mkdirSync(join(f.project, '.claude'));
  writeFileSync(
    join(f.project, '.claude/settings.json'),
    JSON.stringify({ apiKeyHelper: 'printf worktree-key' })
  );
  writeFileSync(
    join(f.project, '.archon/workflows/native.yaml'),
    `name: native
description: isolated credentials
provider: claude
nodes:
  - id: before
    bash: echo executed > before-count
  - id: review
    depends_on: [before]
    wait:
      attention: Ready?
      form: approval
  - id: ai
    depends_on: [review]
    prompt: Say hello
`
  );
  git('add', '.gitignore', '.archon');
  git('commit', '-m', 'Fixture');
  const claudeConfig = join(f.root, 'claude-config');
  mkdirSync(claudeConfig);
  await registerProject(f, false);
  const started = await cli(
    f,
    [
      ...['workflow', 'run', '--workflow', 'native', '--project', 'project'],
      ...['--branch', 'credential-test', '--base', 'main', '--no-follow'],
    ],
    { ...f.env, ...withoutClaudeLogin(claudeConfig) }
  );
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  expect(await listRuns(f, true)).toMatchObject([{ workflow_name: 'native', status: 'failed' }]);
  expect(existsSync(join(f.project, 'before-count'))).toBe(false);
  expect(existsSync(join(isolatedCheckout(f.project), 'before-count'))).toBe(false);
  expect(existsSync(f.trap)).toBe(false);
}, 30000);

test.each([
  {
    config: 'store: files\n',
    env: { DATABASE_URL: 'postgres://unreachable/archon' },
    message: 'DATABASE_URL',
  },
  {
    config: 'store: files\nconcurrency:\n  providers:\n    claude: 1\n',
    env: {},
    message: 'concurrency.providers',
  },
])(
  'file composition refuses $message before SQL',
  async ({ config, env, message }) => {
    const f = fixture(config);
    const result = await cli(f, ['workflow', 'runs', '--json'], { ...f.env, ...env });
    expect(result.code).toBe(1);
    expect(result.output + result.error).toContain(message);
    expect(result.output + result.error).toContain('store: database');
    expect(existsSync(f.trap)).toBe(false);
    expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
  },
  30000
);
test('wake schedule skips provider and file-store startup checks, as it does on SQL', async () => {
  // The schedule installs an OS timer and never opens the store; a bogus operation proves the
  // command was reached without installing anything.
  const f = fixture('store: files\nconcurrency:\n  providers:\n    claude: 1\n');
  const result = await cli(f, ['workflow', 'wake', 'schedule', 'bogus']);
  expect(result.code).toBe(1);
  expect(result.output + result.error).toContain(
    'Unknown workflow wake schedule subcommand: bogus'
  );
  expect(result.output + result.error).not.toContain('concurrency.providers');
}, 30000);
test('SQL-only AI settings fail explicitly under files', async () => {
  const f = fixture();
  const result = await cli(f, ['ai', 'tier', 'list']);
  expect(result.code).toBe(1);
  expect(result.output + result.error).toContain('store: database');
  expect(existsSync(f.trap)).toBe(false);
}, 30000);

test('server startup refuses files before opening SQL or binding a port', async () => {
  const f = fixture();
  const entry = join(f.root, 'server.ts');
  writeFileSync(
    entry,
    `import {mock} from 'bun:test';
import {appendFileSync} from 'node:fs';
const fail=()=>{appendFileSync(${JSON.stringify(f.trap)},'open\\n');throw new Error('SQL open trap');};
const connection=await import(${JSON.stringify(join(repo, 'packages/core/src/db/connection.ts'))});
mock.module(${JSON.stringify(join(repo, 'packages/core/src/db/connection.ts'))},()=>({...connection,getDatabase:fail,getDialect:fail,pool:{query:fail,connect:fail}}));
const {startServer}=await import(${JSON.stringify(join(repo, 'packages/server/src/index.ts'))});
try {await startServer();process.exit(1);}catch(error){console.log(error.name+': '+error.message);process.exit(0);}`
  );
  const { output, error, code } = await f.scope.run([process.execPath, entry], f.project, f.env);
  expect(code).toBe(0);
  expect(error).not.toContain('SQL open trap');
  expect(output).toContain('FileStoreUnsupportedError');
  expect(output).toContain('server');
  expect(output).toContain('store: database');
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);

test('a timer fire under files hands its admitted start to a detached trigger execute', async () => {
  const f = fixture();
  writeFileSync(
    join(f.project, '.archon/workflows/timer.yaml'),
    `name: timer
description: timer resource
worktree:
  enabled: false
nodes:
  - id: hold
    bash: echo "$PPID" > owner; touch started; for _ in $(seq 600); do [ -f release ] && break; sleep 0.1; done; [ -f release ]
`
  );
  // A trigger starts only in a registered project.
  await registerProject(f);
  const identity = await cli(f, ['trigger', 'whoami']);
  expect(identity, identity.output + identity.error).toMatchObject({ code: 0 });
  const config = join(f.root, 'timer.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      sourceInstanceId: 'timer',
      schedule: { intervalSeconds: 60, runAtLoad: false },
      binding: {
        bindingId: 'timer',
        bindingRevision: null,
        hostId: 'timer-host',
        runAsUserId: JSON.parse(identity.output).runAsUserId,
        resource: 'timer',
        capacity: 1,
        overlap: 'queue',
        launch: {
          cwd: f.project,
          workflowName: 'timer',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    })
  );
  const fired = await cli(f, ['trigger', 'fire', '--binding', config]);
  expect(fired, fired.output + fired.error).toMatchObject({ code: 0 });
  const receipt = JSON.parse(fired.output) as {
    bindings: [{ disposition: { status: string; runId?: string } }];
  };
  expect(receipt.bindings[0].disposition.status).toBe('admitted');
  const runId = receipt.bindings[0].disposition.runId;
  // The fire has exited while the start's node still holds at the gate, which only this test
  // opens: run inline, the fire could not have returned. Its owner is another live process.
  try {
    await until(() => existsSync(join(f.project, 'started')));
    expect(existsSync(join(f.project, 'release'))).toBe(false);
    const owner = Number(readFileSync(join(f.project, 'owner'), 'utf8').trim());
    expect(owner).not.toBe(process.pid);
    expect(() => process.kill(owner, 0)).not.toThrow();
    // It runs the fixture entry, so the SQL trap below covers the executor too.
    expect(readFileSync(f.loaded, 'utf8').split('\n')).toContain(String(owner));
    expect((await listRuns(f, false)).find(run => run.id === runId)?.status).toBe('running');
  } finally {
    writeFileSync(join(f.project, 'release'), '');
  }
  await until(async () =>
    (await listRuns(f, false)).some(run => run.id === runId && run.status === 'completed')
  );
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);

test('file-backed bash and script writes record run identity', async () => {
  const f = fixture();
  const initialized = Bun.spawnSync(['git', 'init', '-q', f.project]);
  expect(initialized.exitCode).toBe(0);
  const registered = await cli(f, ['state', 'put', 'operator', '--if-revision', '0'], f.env, '{}');
  expect(registered, registered.output + registered.error).toMatchObject({ code: 0 });
  writeFileSync(
    join(f.project, '.archon/workflows/state.yaml'),
    `name: state
description: state from exec nodes
worktree:
  enabled: false
nodes:
  - id: script-write
    runtime: bun
    script: |
      const command = JSON.parse(process.env.ARCHON_CLI_COMMAND);
      const child = Bun.spawn([...command, 'state', 'patch', 'ledger'], {stdin:'pipe',stdout:'inherit',stderr:'inherit'});
      child.stdin.write('{"ops":[{"op":"append","path":"/seen","value":"script"}]}');
      child.stdin.end();
      if (await child.exited !== 0) throw new Error('State write failed');
  - id: bash-write
    depends_on: [script-write]
    bash: |
      bun -e 'const command = JSON.parse(process.env.ARCHON_CLI_COMMAND); const child = Bun.spawn([...command, "state", "patch", "ledger"], {stdin:"pipe",stdout:"inherit",stderr:"inherit"}); child.stdin.write(JSON.stringify({ops:[{op:"append",path:"/seen",value:"bash"}]})); child.stdin.end(); process.exit(await child.exited);'
`
  );
  await registerProject(f, false);
  const run = await cli(f, runArgs('state'));
  expect(run, run.output + run.error).toMatchObject({ code: 0 });
  const log = await cli(f, ['state', 'log', 'ledger']);
  expect(log, log.output + log.error).toMatchObject({ code: 0 });
  const revisions = JSON.parse(log.output).revisions;
  expect(revisions).toMatchObject([
    {
      revision: 2,
      value: { seen: ['script', 'bash'] },
      writer: { kind: 'run', nodePath: 'bash-write' },
    },
    { revision: 1, writer: { kind: 'run', nodePath: 'script-write' } },
  ]);
  const runs = await cli(f, ['workflow', 'runs', '--json']);
  expect(
    revisions.every(
      (row: { writer: { runId: string } }) =>
        row.writer.runId === JSON.parse(runs.output).runs[0].id
    )
  ).toBe(true);
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);
test('a refused JSON resume prints its refusal and exits 2', async () => {
  const f = fixture();
  await registerProject(f);
  const id = randomUUID();
  const result = await cli(f, ['workflow', 'resume', '--run', id, '--json']);
  expect(result.code, result.error).toBe(2);
  expect(JSON.parse(result.output)).toMatchObject({
    ok: false,
    refusal: { code: 'unknown_run' },
  });
}, 30000);
test('a resume from a directory outside every project continues the run', async () => {
  const f = fixture();
  writeFileSync(
    join(f.project, '.archon/workflows/flaky.yaml'),
    `name: flaky
description: fails once, then passes
worktree:
  enabled: false
nodes:
  - id: once
    bash: test -f failed-once || { touch failed-once; exit 1; }
`
  );
  await registerProject(f);
  // Followed to its end, the failed run exits 1.
  const failed = await cli(f, runArgs('flaky'));
  expect(failed.code, failed.output + failed.error).toBe(1);
  const [run] = await listRuns(f, true);
  expect(run?.status).toBe('failed');
  // The fixture root is neither a git repository nor a registered project. The resume names
  // its run, and its detached owner reads everything from the run's record.
  const resumed = await cli(f, ['workflow', 'resume', '--run', run?.id ?? ''], f.env, '', f.root);
  expect(resumed, resumed.output + resumed.error).toMatchObject({ code: 0 });
  await until(async () =>
    (await listRuns(f, false)).some(r => r.id === run?.id && r.status === 'completed')
  );
}, 30000);
test('state put --raw reads stdin as text and state get --raw prints the value alone', async () => {
  const f = fixture();
  const put = await cli(
    f,
    ['state', 'put', 'notes', '--install', '--raw', '--if-revision', '0'],
    f.env,
    'hello'
  );
  expect(put, put.output + put.error).toMatchObject({ code: 0 });
  const got = await cli(f, ['state', 'get', 'notes', '--install', '--raw']);
  expect(got, got.error).toMatchObject({ code: 0, output: 'hello' });
  expect(existsSync(f.trap)).toBe(false);
}, 30000);
