/**
 * Runs one Windows schedule tick hop by hop against a compiled archon.exe, and fails
 * unless the tick's run succeeds the way `trigger fire` from a terminal does (#6735).
 *
 *   bun scripts/windows-schedule-tick.ts <archon.exe> <work dir>
 *
 * `ARCHON_HOME` must name a scratch directory. A tick runs Task Scheduler -> conhost
 * --headless -> `archon --internal-schedule-launch` (the hidden desktop) -> the `.cmd`
 * wrapper -> `trigger fire`. Each hop starts the same binding one layer further from the
 * terminal, so the first hop whose run fails names the layer that breaks it:
 *
 *   H0  trigger fire from this process          the baseline; must succeed
 *   H1  cmd.exe runs the wrapper                 the wrapper's PATH and cwd
 *   H2  archon --internal-schedule-launch        adds the hidden desktop
 *   H3  the task's action, read from its XML     adds conhost --headless
 *   H4  schtasks /Run                            adds Task Scheduler and its principal
 *
 * The verdict is H4. When Task Scheduler never starts the task (no interactive session for
 * an InteractiveToken principal), the verdict falls back to H3 and the summary says so.
 * Writes evidence.json and summary.md into the work dir, and the summary to
 * GITHUB_STEP_SUMMARY when set.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';

const [archon, workDir] = process.argv.slice(2);
const archonHome = process.env.ARCHON_HOME;
if (archon === undefined || workDir === undefined || archonHome === undefined) {
  console.error('Usage: ARCHON_HOME=<scratch> bun scripts/windows-schedule-tick.ts <archon> <dir>');
  process.exit(2);
}
if (process.platform !== 'win32') {
  console.error('A Task Scheduler tick exists only on Windows');
  process.exit(2);
}

const repo = join(workDir, 'repo');
const bindingFile = join(workDir, 'tick-bash.json');
const RUN_DEADLINE_MS = 240_000;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

interface Command {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], cwd = repo, env = process.env): Command {
  const result = spawnSync(file, args, { cwd, encoding: 'utf8', env, timeout: 600_000 });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? String(result.error) : ''),
  };
}

function cli(args: string[], env: NodeJS.ProcessEnv = process.env): Command {
  const result = spawnSync(archon, args, { cwd: repo, encoding: 'utf8', env, timeout: 600_000 });
  return { code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function json<T>(command: Command, what: string): T {
  try {
    return JSON.parse(command.stdout) as T;
  } catch {
    throw new Error(`${what} printed no JSON (exit ${String(command.code)}): ${command.stderr}`);
  }
}

const tail = (text: string, chars = 1500) => (text.length > chars ? text.slice(-chars) : text);

// --- Setup: a repo whose workflow is the report's, and a binding for it on no item. -------

mkdirSync(join(repo, '.archon', 'workflows'), { recursive: true });
writeFileSync(
  join(repo, '.archon', 'workflows', 'tick-bash.yaml'),
  [
    'name: tick-bash',
    'description: One bash node, as in issue 6735',
    'worktree:',
    '  enabled: false',
    'mutates_checkout: false',
    'nodes:',
    '  - id: report',
    '    bash: |',
    '      set -e',
    '      echo hi',
    '',
  ].join('\n')
);
for (const args of [
  ['init', '-q', '-b', 'main'],
  ['add', '-A'],
  ['-c', 'user.email=tick@example.invalid', '-c', 'user.name=tick', 'commit', '-qm', 'tick'],
]) {
  const git = run('git', args);
  if (git.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${git.stderr}`);
}

// Windows has no $USER; name the CLI identity for this one command only, so no hop
// inherits a variable a real tick would not have.
const whoami = json<{ runAsUserId: string; triggerHost: { hostId: string } }>(
  cli(['trigger', 'whoami'], { ...process.env, ARCHON_USER_ID: process.env.USERNAME ?? 'tick' }),
  'trigger whoami'
);
// A 31-day interval keeps the timer itself from ticking while the hops run; H4 starts the
// task by hand, through the same principal and action a tick uses.
writeFileSync(
  bindingFile,
  JSON.stringify({
    version: 1,
    sourceInstanceId: 'tick-bash',
    binding: {
      bindingId: 'tick-bash',
      bindingRevision: null,
      hostId: whoami.triggerHost.hostId,
      runAsUserId: whoami.runAsUserId,
      resource: 'local:tick-bash',
      overlap: 'queue',
      launch: { cwd: repo, workflowName: 'tick-bash', inputs: {}, isolation: { kind: 'default' } },
    },
    schedule: { intervalSeconds: 31 * 24 * 60 * 60, runAtLoad: false },
  })
);
const install = cli(['trigger', 'schedule', 'install', '--config', bindingFile]);
if (install.code !== 0) {
  throw new Error(`schedule install failed: ${install.stdout}\n${install.stderr}`);
}
const schedules = join(archonHome, 'schedules');
const label = readdirSync(schedules)
  .find(name => name.endsWith('.cmd'))
  ?.slice(0, -'.cmd'.length);
if (label === undefined) throw new Error(`schedule install wrote no wrapper in ${schedules}`);
const wrapper = join(schedules, `${label}.cmd`);
const taskName = `\\Archon\\${label}`;

// --- Hops --------------------------------------------------------------------------------

interface RunSummary {
  id: string;
  status: string;
}

function runIds(): RunSummary[] {
  return json<{ runs: RunSummary[] }>(cli(['workflow', 'runs', '--json']), 'workflow runs').runs;
}

const seen = new Set<string>();

/** The first run that appears after `start`, once it is terminal; undefined by the deadline. */
async function nextRun(): Promise<RunSummary | undefined> {
  const deadline = Date.now() + RUN_DEADLINE_MS;
  while (Date.now() < deadline) {
    const fresh = runIds().find(r => !seen.has(r.id));
    if (fresh !== undefined && TERMINAL.has(fresh.status)) {
      seen.add(fresh.id);
      return fresh;
    }
    await Bun.sleep(3000);
  }
  return undefined;
}

/** The task action exactly as rendered: `<Command>` and `<Arguments>` from the task XML. */
function renderedAction(): { command: string; argumentsLine: string } {
  const xml = readFileSync(join(schedules, `${label}.xml`))
    .subarray(2)
    .toString('utf16le');
  const field = (name: string) => {
    const value = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];
    if (value === undefined) throw new Error(`The task XML has no <${name}>`);
    return value
      .replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')
      .replaceAll('%SystemRoot%', process.env.SystemRoot ?? 'C:\\Windows');
  };
  return { command: field('Command'), argumentsLine: field('Arguments') };
}

const hops: { id: string; what: string; hold?: boolean; start: () => Promise<Command> }[] = [
  {
    id: 'H0',
    what: 'trigger fire from the step',
    start: async () => cli(['trigger', 'fire', '--binding', bindingFile]),
  },
  {
    id: 'H1',
    what: 'cmd.exe runs the wrapper',
    start: async () => run('cmd.exe', ['/d', '/c', wrapper]),
  },
  {
    id: 'H2',
    what: 'archon --internal-schedule-launch (hidden desktop)',
    start: async () => cli(['--internal-schedule-launch', wrapper]),
  },
  {
    // DIAGNOSTIC, removed before landing: H2 while this process holds the desktop open.
    id: 'D2',
    what: 'H2 with the desktop held open by the harness',
    hold: true,
    start: async () => cli(['--internal-schedule-launch', wrapper]),
  },
  {
    id: 'H3',
    what: "the task's action from its XML (conhost --headless)",
    start: async () => {
      const { command, argumentsLine } = renderedAction();
      // Start-Process passes a single argument string through as the raw command line,
      // as Task Scheduler does, and starts the action with no console of its own.
      return run(
        'pwsh',
        [
          '-NoProfile',
          '-Command',
          'Start-Process -FilePath $env:TICK_COMMAND -ArgumentList $env:TICK_ARGUMENTS -Wait',
        ],
        repo,
        { ...process.env, TICK_COMMAND: command, TICK_ARGUMENTS: argumentsLine }
      );
    },
  },
  {
    id: 'H4',
    what: 'schtasks /Run (Task Scheduler)',
    start: async () => run('schtasks.exe', ['/Run', '/TN', taskName]),
  },
];

interface HopResult {
  id: string;
  what: string;
  command: Command;
  run?: {
    id: string;
    status: string;
    error: unknown;
    firstFailedNode: unknown;
    checkoutBaseline: unknown;
  };
}

// DIAGNOSTIC, removed before landing: Git Bash and git run inside a wrapper on the hidden
// desktop, while the launcher still holds it.
function holdDesktop(): () => void {
  const user32 = dlopen('user32.dll', {
    CreateDesktopW: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.u64,
    },
    CloseDesktop: { args: [FFIType.u64], returns: FFIType.i32 },
  }).symbols;
  const desktop = user32.CreateDesktopW(
    Buffer.from('ArchonSchedules\0', 'utf16le'),
    null,
    null,
    0,
    0x0003,
    null
  );
  if (desktop === 0n) throw new Error('CreateDesktopW failed');
  return () => {
    user32.CloseDesktop(desktop);
  };
}
const d1Wrapper = join(workDir, 'd1.cmd');
const d1Out = join(workDir, 'd1.out');
writeFileSync(
  d1Wrapper,
  [
    '@echo off',
    `"C:\\Program Files\\Git\\bin\\bash.exe" -c "echo bash ran" > "${d1Out}" 2>&1`,
    `echo bash exit %ERRORLEVEL% >> "${d1Out}"`,
    `git --version >> "${d1Out}" 2>&1`,
    `echo git exit %ERRORLEVEL% >> "${d1Out}"`,
    '',
  ].join('\r\n')
);
const d1 = cli(['--internal-schedule-launch', d1Wrapper]);
const d1Text = `launcher exit ${String(d1.code)}\n${(() => {
  try {
    return readFileSync(d1Out, 'utf8');
  } catch {
    return '(no output file)';
  }
})()}`;
console.log(`D1: bash and git inside a wrapper on the hidden desktop\n${d1Text}`);

const results: HopResult[] = [];
for (const r of runIds()) seen.add(r.id);
for (const hop of hops) {
  console.log(`${hop.id}: ${hop.what}`);
  const release = hop.hold ? holdDesktop() : undefined;
  const command = await hop.start();
  const found = await nextRun();
  release?.();
  let summary: HopResult['run'];
  if (found !== undefined) {
    const got = json<Record<string, unknown>>(
      cli(['workflow', 'get', found.id, '--json']),
      'workflow get'
    );
    writeFileSync(join(workDir, `${hop.id}-run.json`), JSON.stringify(got, null, 2));
    const record = got.terminal_record as Record<string, unknown> | null;
    const nodes = (record?.nodes ?? []) as { error?: string }[];
    summary = {
      id: found.id,
      status: found.status,
      error: nodes.find(n => n.error)?.error ?? record?.error ?? null,
      firstFailedNode: record?.first_failed_node ?? null,
      checkoutBaseline: got.checkout_baseline ?? null,
    };
  }
  results.push({ id: hop.id, what: hop.what, command, ...(summary ? { run: summary } : {}) });
  console.log(`  -> ${summary ? `${summary.status} (${summary.id})` : 'no run by the deadline'}`);
}

// --- Evidence ----------------------------------------------------------------------------

const logs = readdirSync(schedules)
  .filter(name => name.endsWith('.log'))
  .map(name => ({ name, text: tail(readFileSync(join(schedules, name), 'utf8'), 4000) }));
const pathLine = readFileSync(wrapper, 'utf8')
  .split('\r\n')
  .find(line => line.startsWith('set "PATH='));
const environment = {
  whoami: run('whoami', []).stdout.trim(),
  sessions: (() => {
    const q = run('query', ['user']);
    return (q.stdout || q.stderr).trim();
  })(),
  task: run('schtasks.exe', ['/Query', '/TN', taskName, '/V', '/FO', 'LIST']).stdout.trim(),
  wrapperPath: pathLine ?? null,
  stepPath: process.env.PATH ?? null,
};

const passed = (hop: HopResult | undefined) => hop?.run?.status === 'completed';
const byId = (id: string) => results.find(r => r.id === id);
const h4 = byId('H4');
const verdictHop = h4?.run === undefined ? byId('H3') : h4;
const verdict = !passed(byId('H0'))
  ? 'harness broken: H0, trigger fire from the step, did not succeed'
  : passed(verdictHop)
    ? `passed on ${verdictHop?.id ?? '?'}`
    : `failed on ${verdictHop?.id ?? '?'}`;

const cell = (value: unknown) =>
  (typeof value === 'string' ? value : JSON.stringify(value))
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ');
const summary = [
  '## Windows schedule tick, hop by hop (#6735)',
  '',
  `Verdict: **${verdict}**${h4?.run === undefined ? ' (H4 started no run, so H3 is the verdict; Task Scheduler itself is unproven)' : ''}`,
  '',
  '| Hop | What | Command exit | Run | Run error | Checkout |',
  '|---|---|---|---|---|---|',
  ...results.map(
    r =>
      `| ${[
        r.id,
        r.what,
        r.command.code,
        r.run ? `${r.run.status} ${r.run.id}` : 'none',
        r.run ? r.run.error : tail(r.command.stderr, 300),
        r.run ? r.run.checkoutBaseline : '',
      ]
        .map(cell)
        .join(' | ')} |`
  ),
  '',
  '```text',
  `D1, bash and git inside a wrapper on the hidden desktop:\n${d1Text}`,
  '```',
  '',
  `Account: \`${environment.whoami}\``,
  '',
  '```text',
  `query user:\n${environment.sessions}`,
  '',
  `schtasks /Query /V:\n${environment.task}`,
  '',
  `wrapper: ${environment.wrapperPath ?? '(no PATH line)'}`,
  '',
  ...logs.map(log => `${log.name}:\n${log.text}`),
  '```',
  '',
].join('\n');

writeFileSync(
  join(workDir, 'evidence.json'),
  JSON.stringify({ verdict, results, environment, logs }, null, 2)
);
writeFileSync(join(workDir, 'summary.md'), summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
console.log(summary);

process.exit(verdict.startsWith('passed') ? 0 : 1);
