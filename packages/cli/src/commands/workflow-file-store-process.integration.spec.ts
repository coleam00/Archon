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
// refusals, the progress a foreground run prints, admission and exit codes across
// processes, SIGINT, a detached launch, and nodes that start a nested CLI. The store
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
    trap = join(root, 'sql-opens');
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
    approval:
      message: Approve?
      decisions:
        - id: approve
        - id: reject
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
  return { scope, root, project, home, entry, trap, env };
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
/** Starts the CLI and resolves once it logs that its start waits for admission. */
async function startUntilItWaits(f: Fixture, args: string[]) {
  const command = [process.execPath, f.entry, ...args, '--verbose'];
  const started = f.scope.start(command, f.project, f.env);
  await until(() => started.printed().includes('workflow.start_wait'));
  return started;
}

test('a foreground run refuses per-user GitHub under files, and prints its progress to the gate', async () => {
  const f = fixture();
  f.env.GITHUB_APP_ID = '123';
  f.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  f.env.GITHUB_TOKEN = '';
  f.env.GITHUB_APP_PRIVATE_KEY = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
  // Per-user GitHub needs stored user tokens, so files refuse it rather than run unscrubbed.
  const perUser = await cli(f, ['workflow', 'run', 'portable', '--folder', '--no-worktree']);
  expect(perUser.code).toBe(1);
  expect(perUser.output + perUser.error).toContain('per-user GitHub');
  expect(perUser.output + perUser.error).toContain('store: database');
  expect(existsSync(join(f.project, 'before-count'))).toBe(false);
  // The GitHub App alone still initializes for file-backed runs.
  f.env.TOKEN_ENCRYPTION_KEY = '';
  const started = await cli(f, ['workflow', 'run', 'portable', '--folder', '--no-worktree']);
  expect(started.error).not.toContain('SQL open trap');
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
  // The foreground renders progress from the file store's committed rows.
  expect(started.error).toContain('[workflow] Transcript: ');
  expect(started.error).toContain('[before] Started\n');
  expect(started.error).toMatch(/\[before\] Completed \(\d/);
  expect(started.error).toContain('[review] Waiting for approval: Approve?\n');
  expect((await listRuns(f, false)).map(run => run.status)).toEqual(['paused']);
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);

test('a hand start waits while its resource is full and --no-wait refuses it', async () => {
  const f = fixture('store: files\nconcurrency:\n  resources:\n    build: 1\n');
  const workflow = (name: string, bash: string): void =>
    writeFileSync(
      join(f.project, `.archon/workflows/${name}.yaml`),
      `name: ${name}\ndescription: holds build\nresource: build\nmutates_checkout: false\nworktree:\n  enabled: false\nnodes:\n  - id: work\n    bash: ${bash}\n`
    );
  workflow('held', 'touch held-started; while [ ! -f release ]; do sleep 0.1; done');
  workflow('quick', 'echo ran > quick-ran');
  const run = (...args: string[]) =>
    cli(f, ['workflow', 'run', ...args, '--folder', '--no-worktree']);
  const held = run('held');
  while (!existsSync(join(f.project, 'held-started'))) await Bun.sleep(50);

  const refused = await run('quick', '--no-wait');
  expect(refused.code, refused.output + refused.error).not.toBe(0);
  // Both workflows are read-only, so the held run does not hold the checkout against this
  // start; only the full slot refuses it.
  expect(refused.output + refused.error).toContain("Resource 'build' is full (held by run ");
  expect(existsSync(join(f.project, 'quick-ran'))).toBe(false);

  const quick = ['workflow', 'run', 'quick', '--folder', '--no-worktree'];
  const waiting = await startUntilItWaits(f, quick);
  expect(existsSync(join(f.project, 'quick-ran'))).toBe(false);
  writeFileSync(join(f.project, 'release'), '');
  expect(await held).toMatchObject({ code: 0 });
  const waited = await waiting.result;
  expect(waited, waited.output + waited.error).toMatchObject({ code: 0 });
  expect(readFileSync(join(f.project, 'quick-ran'), 'utf8')).toBe('ran\n');
}, 60000);
// Windows has no SIGINT or SIGTERM delivery to a child: kill() ends it at once, so no
// handler can fail the pending run. There the wait ends like any abrupt kill.
test.skipIf(process.platform === 'win32')(
  'interrupting a hand start that waits for its resource leaves no pending run or request',
  async () => {
    const f = fixture('store: files\n');
    const workflow = (name: string, bash: string): void =>
      writeFileSync(
        join(f.project, `.archon/workflows/${name}.yaml`),
        `name: ${name}\ndescription: holds build\nresource: build\nmutates_checkout: false\nworktree:\n  enabled: false\nnodes:\n  - id: work\n    bash: ${bash}\n`
      );
    workflow('held', 'touch held-started; while [ ! -f release ]; do sleep 0.1; done');
    workflow('quick', 'echo ran > quick-ran');
    const args = (name: string) => ['workflow', 'run', name, '--folder', '--no-worktree'];
    const held = cli(f, args('held'));
    while (!existsSync(join(f.project, 'held-started'))) await Bun.sleep(50);

    const waiting = await startUntilItWaits(f, args('quick'));
    waiting.child.kill('SIGINT');
    const interrupted = await waiting.result;
    expect(interrupted.code).not.toBe(0);
    writeFileSync(join(f.project, 'release'), '');
    expect(await held).toMatchObject({ code: 0 });

    const runs: { id: string; workflow_name: string; status: string }[] = JSON.parse(
      (await cli(f, ['workflow', 'runs', '--json'])).output
    ).runs;
    const quick = runs.find(run => run.workflow_name === 'quick');
    expect(quick?.status).toBe('failed');
    const request = await cli(f, ['trigger', 'inspect', quick?.id ?? 'missing']);
    expect(request.code).not.toBe(0);
    expect(request.output + request.error).toContain('Trigger receipt or request not found');
    expect(existsSync(join(f.project, 'quick-ran'))).toBe(false);
  },
  60000
);
test('isolated Claude CLI checks the worktree after the launch checkout (detached)', async () => {
  // The detached child, not the launcher, refuses in the worktree: the launch exits 0 and
  // the run fails before any node.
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
    approval:
      message: Ready?
      decisions:
        - id: approve
        - id: reject
  - id: ai
    depends_on: [review]
    prompt: Say hello
`
  );
  git('add', '.gitignore', '.archon');
  git('commit', '-m', 'Fixture');
  const claudeConfig = join(f.root, 'claude-config');
  mkdirSync(claudeConfig);
  const started = await cli(
    f,
    ['workflow', 'run', 'native', '--branch', 'credential-test', '--base', 'main', '--detach'],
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
  expect(result.output + result.error).toContain('Usage: archon workflow wake schedule');
  expect(result.output + result.error).not.toContain('concurrency.providers');
}, 30000);
test('SQL-only AI settings fail explicitly under files', async () => {
  const f = fixture();
  const result = await cli(f, ['ai', 'show']);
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

test.each(['head', 'codebases'])(
  'non-git folder lookup preserves malformed %s errors',
  async member => {
    const f = fixture();
    mkdirSync(join(f.home, 'store/host'), { recursive: true });
    writeFileSync(
      join(f.home, member === 'head' ? 'store/head.json' : 'store/host/codebases.json'),
      member === 'head' ? '{"format":99,"seq":0}' : '{'
    );
    const result = await cli(f, ['workflow', 'run', 'portable', '--quiet']);
    expect(result.code).toBe(1);
    expect(result.output + result.error).not.toContain('Not in a git repository');
    expect(result.output + result.error).toContain(member === 'head' ? 'Invalid input' : 'JSON');
    expect(existsSync(f.trap)).toBe(false);
  },
  30000
);
test('a timer fire under files hands its admitted start to a detached trigger execute', async () => {
  const f = fixture();
  writeFileSync(
    join(f.project, '.archon/workflows/register.yaml'),
    'name: register\ndescription: register project\nworktree:\n  enabled: false\nnodes:\n  - id: ready\n    bash: echo ready\n'
  );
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
  // A trigger starts only in a registered project; a folder run registers this one.
  const registered = await cli(f, ['workflow', 'run', 'register', '--folder', '--no-worktree']);
  expect(registered, registered.output + registered.error).toMatchObject({ code: 0 });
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

test('file-backed bash and script writes record run identity; checkout writes register their project', async () => {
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
  const run = await cli(f, ['workflow', 'run', 'state', '--no-worktree']);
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
  expect(existsSync(join(f.home, 'store/host/codebases.json'))).toBe(true);
  expect(existsSync(f.trap)).toBe(false);
  expect(existsSync(join(f.home, 'archon.db'))).toBe(false);
}, 30000);
test('a refused JSON resume prints its refusal and exits 2', async () => {
  const f = fixture();
  // A folder run registers the project the resume resolves in.
  const started = await cli(f, ['workflow', 'run', 'portable', '--folder', '--no-worktree']);
  expect(started, started.output + started.error).toMatchObject({ code: 0 });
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
  const failed = await cli(f, ['workflow', 'run', 'flaky', '--folder', '--no-worktree']);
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
