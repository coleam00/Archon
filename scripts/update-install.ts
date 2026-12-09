#!/usr/bin/env bun
/**
 * Update an Archon install that runs from a source checkout, on demand, without breaking
 * running work. It holds new starts, waits for live runs to finish on their own, backs up
 * the database, fast-forwards the checkout, installs dependencies, checks the install, and
 * lifts only the hold it set, only when every step passed.
 *
 * Usage:
 *   bun run update:install [--dry-run] [--json] [--ref <ref>] [--remote <name>]
 *     [--checkout <dir>] [--backup-dir <dir>] [--workflow-source <dir>]...
 *     [--wait-minutes <n>] [--database-backed-up]
 *
 * Everything it learns about the install comes from the engine: the hold, the live runs
 * and the wake job from the CLI's JSON, the database from the engine's own store
 * selection, and the pack sources from the trigger files the engine reads. It cancels
 * nothing, deletes nothing, and never lifts a hold it did not set.
 */
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

export type StepStatus = 'done' | 'failed' | 'skipped' | 'planned';

export interface Step {
  name: string;
  status: StepStatus;
  summary: string;
  /** The tail of a command's output, kept as evidence; never parsed. */
  output?: string;
}

export interface InstallHold {
  setBy: string;
  setAt: string;
}

export interface UpdateReport {
  ok: boolean;
  dryRun: boolean;
  checkout: string;
  from: string;
  /** The commit the checkout is moved to, null when the target did not resolve. */
  target: string | null;
  targetRef: string;
  hold: {
    /** A hold someone else set before this update; it is never lifted here. */
    before: InstallHold | null;
    setByThisUpdate: boolean;
    liftedByThisUpdate: boolean;
  };
  steps: Step[];
  /** What the operator restarts by hand: the engine has no supported restart for these. */
  restart: string[];
  message: string;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Store =
  | { kind: 'sqlite'; path: string }
  | { kind: 'postgresql' }
  /** The store selection could not be read; the CLI says why when it opens the store. */
  | { kind: 'unknown'; error: string };

/** A workflow source to validate, in the project its binding launches in. */
export interface WorkflowSource {
  source: string;
  cwd: string;
}

export interface UpdateOptions {
  checkout: string;
  dryRun: boolean;
  remote: string;
  /** Defaults to `<remote>/dev`. */
  ref?: string;
  backupDir: string;
  waitMinutes: number;
  pollSeconds: number;
  restartSeconds: number;
  /** PostgreSQL only: the operator took a backup the script cannot take. */
  databaseBackedUp: boolean;
  workflowSources: string[];
}

export interface UpdateDeps {
  /** Run a command; never throws for a nonzero exit. */
  exec(argv: string[], cwd: string): Promise<CommandResult>;
  /** The Archon CLI of the checkout being updated, so checks run the code just installed. */
  archon: (...args: string[]) => string[];
  store: Store;
  /** The pack sources the install's trigger files name, read by the engine. */
  discoverSources(): Promise<WorkflowSource[]>;
  /** Copy the SQLite database to `dest` and return its `quick_check` verdict. */
  backupSqlite(path: string, dest: string): Promise<string>;
  /** Where `archon` on PATH resolves, or null when it is not on PATH. */
  archonOnPath(): string | null;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

/** Thrown to end the update at a step; the report records it. */
class StepFailure extends Error {}

const OUTPUT_TAIL_LINES = 40;

function tail(result: CommandResult): string {
  const text = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  return text.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${what}: expected a JSON object`);
  return value as Record<string, unknown>;
}

function readHold(value: unknown, what: string): InstallHold | null {
  if (value === null) return null;
  const hold = asRecord(value, what);
  if (typeof hold.setBy !== 'string' || typeof hold.setAt !== 'string')
    throw new Error(`${what}: hold has no setBy and setAt`);
  return { setBy: hold.setBy, setAt: hold.setAt };
}

function readArray(value: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`${what}: expected an array`);
  return value.map(entry => asRecord(entry, what));
}

interface RunsRead {
  hold: InstallHold | null;
  live: number;
  paused: number;
}

interface WakeJob {
  installed: boolean;
  registered: boolean;
  lastPass: { pid: number; at: string } | undefined;
}

const SERVICE_NOTES = [
  'A running `archon serve` keeps the code it loaded and the engine has no supported restart for it: restart it with whatever supervises it.',
  'Other long-lived archon processes you started, such as `workflow attention --watch`, keep the code they loaded: restart them.',
];

/** One update: each step records itself in the report, and a failed step throws `StepFailure`. */
class Update {
  readonly report: UpdateReport;
  private readonly steps: Step[] = [];
  private sources: WorkflowSource[] = [];
  private wake: WakeJob = { installed: false, registered: false, lastPass: undefined };

  constructor(
    private readonly options: UpdateOptions,
    private readonly deps: UpdateDeps
  ) {
    this.report = {
      ok: false,
      dryRun: options.dryRun,
      checkout: options.checkout,
      from: '',
      target: null,
      targetRef: options.ref ?? `${options.remote}/dev`,
      hold: { before: null, setByThisUpdate: false, liftedByThisUpdate: false },
      steps: this.steps,
      restart: [],
      message: '',
    };
  }

  async run(): Promise<UpdateReport> {
    try {
      const target = await this.preflight();
      if (target === undefined)
        return this.finish(`Already at ${this.report.targetRef}; nothing to update.`);
      if (this.options.dryRun) {
        this.plan();
        return this.finish('Dry run: nothing was changed.');
      }
      await this.hold();
      await this.waitForQuiet();
      await this.backup();
      await this.fastForward(target);
      const installedAt = await this.install();
      await this.checks();
      await this.wakeRestart(installedAt);
      const failed = this.steps.filter(entry => entry.status === 'failed');
      if (failed.length > 0)
        throw new StepFailure(`checks failed: ${failed.map(entry => entry.name).join(', ')}`);
      await this.lift();
      return this.finish(`Updated to ${this.report.targetRef} (${target.slice(0, 12)}).`);
    } catch (error) {
      return this.stopped(error);
    }
  }

  private finish(message: string): UpdateReport {
    this.report.ok = true;
    this.report.message = message;
    return this.report;
  }

  private stopped(error: unknown): UpdateReport {
    // A CLI answer this script cannot read ends the update like a failed step, so the
    // report, and what it says about the hold, is always printed.
    if (!(error instanceof StepFailure))
      this.step('unexpected', 'failed', error instanceof Error ? error.message : String(error));
    const { hold } = this.report;
    let holdNote = '';
    if (hold.setByThisUpdate && !hold.liftedByThisUpdate)
      holdNote =
        ' The hold this update set is still set: fix the failure, then run the update again or lift it with `archon hold lift`.';
    else if (hold.before) holdNote = ` The hold set by ${hold.before.setBy} stays set.`;
    const reason = error instanceof StepFailure ? error.message : this.steps.at(-1)?.summary;
    this.report.message = `Update stopped: ${reason}.${holdNote}`;
    return this.report;
  }

  private step(name: string, status: StepStatus, summary: string, output?: string): void {
    this.steps.push({ name, status, summary, ...(output ? { output } : {}) });
  }

  private fail(name: string, summary: string, output?: string): never {
    this.step(name, 'failed', summary, output);
    throw new StepFailure(summary);
  }

  private git(...args: string[]): Promise<CommandResult> {
    return this.deps.exec(['git', ...args], this.options.checkout);
  }

  private async gitOut(name: string, ...args: string[]): Promise<string> {
    const result = await this.git(...args);
    if (result.code !== 0)
      this.fail(name, `git ${args.join(' ')} exited ${result.code}`, tail(result));
    return result.stdout.trim();
  }

  /** Run an Archon command that prints JSON and parse it; a refusal fails the step. */
  private async archonJson(name: string, ...args: string[]): Promise<Record<string, unknown>> {
    const command = `archon ${args.join(' ')}`;
    const result = await this.deps.exec(this.deps.archon(...args), this.options.checkout);
    if (result.code !== 0) this.fail(name, `${command} exited ${result.code}`, tail(result));
    try {
      return asRecord(JSON.parse(result.stdout), command);
    } catch (error) {
      return this.fail(
        name,
        `${command} printed no JSON this script reads: ${(error as Error).message}`,
        tail(result)
      );
    }
  }

  /**
   * Runs that are live: running, or pending and about to start. A pending hand start that
   * waits for the hold is not live: it starts only after the lift, so waiting on it would
   * never end.
   */
  private async readRuns(name: string): Promise<RunsRead> {
    const status = await this.archonJson(name, 'workflow', 'status', '--all', '--json');
    const runs = readArray(status.runs, 'workflow status --json runs');
    const heldHandStarts = readArray(status.heldStarts, 'workflow status --json heldStarts').filter(
      start => start.kind === 'run'
    ).length;
    const listed = await this.archonJson(
      name,
      'workflow',
      'runs',
      '--all',
      '--json',
      '--limit',
      '1'
    );
    const counts = asRecord(listed.counts, 'workflow runs --json counts');
    if (typeof counts.pending !== 'number')
      return this.fail(name, 'archon workflow runs --json printed no pending count');
    const running = runs.filter(run => run.status === 'running').length;
    return {
      hold: readHold(status.hold, 'workflow status --json'),
      live: running + Math.max(0, counts.pending - heldHandStarts),
      paused: runs.filter(run => run.status === 'paused').length,
    };
  }

  private async readWakeJob(name: string): Promise<WakeJob> {
    const status = await this.archonJson(name, 'workflow', 'wake', 'schedule', 'status', '--json');
    const lastPass =
      status.lastPass === undefined ? undefined : asRecord(status.lastPass, 'wake lastPass');
    const readable =
      lastPass && typeof lastPass.pid === 'number' && typeof lastPass.at === 'string';
    return {
      installed: status.installed === true,
      registered: status.registered === true,
      lastPass: readable ? { pid: lastPass.pid as number, at: lastPass.at as string } : undefined,
    };
  }

  /** Reads only, so a refusal here leaves the install as it was. Returns the target, or undefined when already there. */
  private async preflight(): Promise<string | undefined> {
    const { options, report } = this;
    report.from = await this.gitOut('preflight', 'rev-parse', 'HEAD');
    const dirty = await this.gitOut('preflight', 'status', '--porcelain');
    if (dirty)
      this.fail(
        'preflight',
        'the checkout has local changes; commit or move them, then run the update again',
        dirty
      );
    if (!options.dryRun) await this.gitOut('preflight', 'fetch', '--quiet', options.remote);
    const target = await this.gitOut(
      'preflight',
      'rev-parse',
      '--verify',
      `${report.targetRef}^{commit}`
    );
    report.target = target;
    if ((await this.git('merge-base', '--is-ancestor', report.from, target)).code !== 0)
      this.fail(
        'preflight',
        `${report.targetRef} is not a fast-forward of the checkout's ${report.from}`
      );
    this.checkStore();
    this.sources = await this.readSources();
    const before = await this.readRuns('preflight');
    report.hold.before = before.hold;
    this.wake = await this.readWakeJob('preflight');
    this.step('preflight', 'done', this.describeInstall(before, target).join('; '));
    return report.from === target ? undefined : target;
  }

  private checkStore(): void {
    const { store } = this.deps;
    if (store.kind === 'unknown')
      this.fail('preflight', `the install's store could not be read: ${store.error}`);
    if (store.kind === 'postgresql' && !this.options.databaseBackedUp && !this.options.dryRun)
      this.fail(
        'preflight',
        'the install uses PostgreSQL, which this script does not back up: take a backup with pg_dump or your provider, then run again with --database-backed-up'
      );
  }

  private async readSources(): Promise<WorkflowSource[]> {
    let discovered: WorkflowSource[];
    try {
      discovered = await this.deps.discoverSources();
    } catch (error) {
      return this.fail('preflight', `the trigger files did not read: ${(error as Error).message}`);
    }
    return [
      ...this.options.workflowSources.map(source => ({ source, cwd: this.options.checkout })),
      ...discovered,
    ].filter(
      (entry, index, all) =>
        all.findIndex(other => other.source === entry.source && other.cwd === entry.cwd) === index
    );
  }

  private describeInstall(before: RunsRead, target: string): string[] {
    const { report, deps, wake, sources } = this;
    const from = report.from.slice(0, 12);
    const onPath = deps.archonOnPath();
    let path = `archon on PATH runs ${onPath}, not this checkout`;
    if (onPath === null) path = 'archon is not on PATH';
    else if (onPath.startsWith(join(this.options.checkout, 'packages', 'cli')))
      path = 'archon on PATH runs this checkout';
    return [
      report.from === target
        ? `already at ${report.targetRef} (${from})`
        : `${from} -> ${report.targetRef} (${target.slice(0, 12)})`,
      this.options.dryRun ? 'dry run: no fetch, target read from local refs' : 'fetched',
      `store ${deps.store.kind === 'sqlite' ? `sqlite at ${deps.store.path}` : deps.store.kind}`,
      before.hold
        ? `hold already set by ${before.hold.setBy} at ${before.hold.setAt}`
        : 'no hold set',
      `${before.live} live run(s), ${before.paused} paused`,
      sources.length > 0
        ? `pack sources to validate: ${sources.map(entry => entry.source).join(', ')}`
        : 'no pack source beyond the checkout',
      wake.installed
        ? `wake job installed${wake.registered ? '' : ' but not loaded'}`
        : 'no wake job',
      path,
    ];
  }

  private plan(): void {
    const { options, deps, report, wake } = this;
    const before = report.hold.before;
    this.step(
      'hold',
      'planned',
      before ? `keep the hold ${before.setBy} set; this update will not lift it` : 'archon hold set'
    );
    this.step(
      'drain',
      'planned',
      `wait up to ${options.waitMinutes} minute(s) for live runs to end`
    );
    this.step(
      'backup',
      'planned',
      deps.store.kind === 'sqlite'
        ? `copy ${deps.store.path} into ${options.backupDir} and run quick_check on the copy`
        : 'PostgreSQL: needs --database-backed-up after you take a backup'
    );
    this.step(
      'fast-forward',
      'planned',
      `git fetch ${options.remote}; git merge --ff-only ${report.targetRef}`
    );
    this.step('install', 'planned', 'bun install --frozen-lockfile');
    this.step('doctor', 'planned', 'archon doctor');
    this.step('trigger-check', 'planned', 'archon trigger check --json');
    this.step('validate', 'planned', 'archon validate workflows --json, in the checkout');
    for (const { source, cwd } of this.sources)
      this.step(
        'validate',
        'planned',
        `archon validate workflows --workflow-source ${source} --json, in ${cwd}`
      );
    this.step(
      'wake-restart',
      'planned',
      wake.installed && wake.registered
        ? 'wait for the wake job to restart on the new code (its watch exits when the engine changes)'
        : 'no loaded wake job to restart'
    );
    this.step(
      'lift',
      'planned',
      before
        ? 'leave the hold set: this update did not set it'
        : 'archon hold lift, only when every step passed'
    );
  }

  /** `hold set` keeps a hold that is already set and says so, so ownership is decided by the same write that would take it. */
  private async hold(): Promise<void> {
    const held = await this.archonJson('hold', 'hold', 'set', '--json');
    const { hold } = this.report;
    if (held.alreadySet === true) {
      hold.before = readHold(held.hold, 'hold set --json');
      this.step(
        'hold',
        'skipped',
        `the hold set by ${hold.before?.setBy} at ${hold.before?.setAt} stays; this update will not lift it`
      );
      return;
    }
    hold.before = null;
    hold.setByThisUpdate = true;
    this.step('hold', 'done', 'new starts are held');
  }

  private async waitForQuiet(): Promise<void> {
    const { options, deps } = this;
    const deadline = deps.now().getTime() + options.waitMinutes * 60_000;
    for (;;) {
      const { live, paused } = await this.readRuns('drain');
      if (live === 0) {
        const pausedNote =
          paused > 0 ? `; ${paused} paused run(s) stay paused and continue after the update` : '';
        this.step('drain', 'done', `no live run${pausedNote}`);
        return;
      }
      if (deps.now().getTime() >= deadline)
        this.fail(
          'drain',
          `${live} run(s) still live after ${options.waitMinutes} minute(s); nothing was cancelled`
        );
      await deps.sleep(options.pollSeconds * 1000);
    }
  }

  private async backup(): Promise<void> {
    const { options, deps, report } = this;
    if (deps.store.kind !== 'sqlite') {
      this.step('backup', 'skipped', 'PostgreSQL: the operator confirmed a backup');
      return;
    }
    const stamp = deps.now().toISOString().replace(/[:.]/g, '-');
    const dest = join(options.backupDir, `archon-${stamp}-${report.from.slice(0, 12)}.db`);
    let verdict: string;
    try {
      await mkdir(options.backupDir, { recursive: true });
      verdict = await deps.backupSqlite(deps.store.path, dest);
    } catch (error) {
      return this.fail('backup', `backup to ${dest} failed: ${(error as Error).message}`);
    }
    if (verdict !== 'ok') this.fail('backup', `quick_check on ${dest} reported: ${verdict}`);
    this.step('backup', 'done', `${dest} (quick_check ok)`);
  }

  private async fastForward(target: string): Promise<void> {
    // A paused run can be answered and resume while the update waits; check once more right
    // before the code changes.
    if ((await this.readRuns('fast-forward')).live > 0) await this.waitForQuiet();
    if (await this.gitOut('fast-forward', 'status', '--porcelain'))
      this.fail('fast-forward', 'the checkout changed while the update waited; nothing was merged');
    await this.gitOut('fast-forward', 'merge', '--ff-only', '--quiet', target);
    this.step('fast-forward', 'done', `now at ${target.slice(0, 12)}`);
  }

  private async install(): Promise<Date> {
    const result = await this.deps.exec(
      [process.execPath, 'install', '--frozen-lockfile'],
      this.options.checkout
    );
    if (result.code !== 0)
      this.fail('install', 'bun install --frozen-lockfile failed', tail(result));
    this.step('install', 'done', 'dependencies installed');
    return this.deps.now();
  }

  /** Every check runs, so one report names every failure; any failure keeps the hold. */
  private async checks(): Promise<void> {
    const check = async (name: string, summary: string, args: string[], cwd: string) => {
      const result = await this.deps.exec(this.deps.archon(...args), cwd);
      this.step(name, result.code === 0 ? 'done' : 'failed', summary, tail(result));
    };
    const { checkout } = this.options;
    await check('doctor', 'archon doctor', ['doctor'], checkout);
    await check('trigger-check', 'archon trigger check', ['trigger', 'check', '--json'], checkout);
    await check(
      'validate',
      'archon validate workflows, in the checkout',
      ['validate', 'workflows', '--json'],
      checkout
    );
    for (const { source, cwd } of this.sources)
      await check(
        'validate',
        `archon validate workflows --workflow-source ${source}, in ${cwd}`,
        ['validate', 'workflows', '--workflow-source', source, '--json'],
        cwd
      );
  }

  /**
   * The wake job's watch exits when the checkout's commit changes, and its scheduler starts
   * it again on the new code. A pass from a new process after the install proves it.
   */
  private async wakeRestart(installedAt: Date): Promise<void> {
    const { wake, deps, options, report } = this;
    report.restart.push(...SERVICE_NOTES);
    if (!wake.installed) {
      report.restart.unshift(
        'A `workflow wake --watch` you started yourself keeps the code it loaded: restart it.'
      );
      return;
    }
    if (!wake.registered) {
      this.step(
        'wake-restart',
        'skipped',
        'the wake job is installed but not loaded; nothing restarted'
      );
      return;
    }
    const deadline = installedAt.getTime() + options.restartSeconds * 1000;
    for (;;) {
      const pass = (await this.readWakeJob('wake-restart')).lastPass;
      if (pass && pass.pid !== wake.lastPass?.pid && Date.parse(pass.at) >= installedAt.getTime()) {
        this.step('wake-restart', 'done', `the wake job passes again as pid ${pass.pid}`);
        return;
      }
      if (deps.now().getTime() >= deadline) {
        this.step(
          'wake-restart',
          'failed',
          `no pass from a restarted wake watch within ${options.restartSeconds}s; check archon workflow wake schedule status`
        );
        return;
      }
      await deps.sleep(5000);
    }
  }

  private async lift(): Promise<void> {
    const { hold } = this.report;
    if (!hold.setByThisUpdate) {
      this.step('lift', 'skipped', 'the hold was set before this update; it stays set');
      return;
    }
    const lifted = await this.deps.exec(
      this.deps.archon('hold', 'lift', '--json'),
      this.options.checkout
    );
    hold.liftedByThisUpdate = true;
    if (lifted.code !== 0)
      this.fail(
        'lift',
        'the hold is lifted, but a host did not drain; run the command it names',
        tail(lifted)
      );
    this.step('lift', 'done', 'the hold this update set is lifted');
  }
}

export function updateInstall(options: UpdateOptions, deps: UpdateDeps): Promise<UpdateReport> {
  return new Update(options, deps).run();
}

export function renderReport(report: UpdateReport): string {
  const mark: Record<StepStatus, string> = {
    done: 'ok',
    failed: 'FAILED',
    skipped: 'skipped',
    planned: 'plan',
  };
  const lines = [`Archon update of ${report.checkout}${report.dryRun ? ' (dry run)' : ''}`];
  for (const entry of report.steps) {
    lines.push(`  ${mark[entry.status].padEnd(8)}${entry.name}: ${entry.summary}`);
    if (entry.status === 'failed' && entry.output)
      lines.push(...entry.output.split('\n').map(line => `            ${line}`));
  }
  for (const note of report.restart) lines.push(`  restart ${note}`);
  lines.push(report.message);
  return lines.join('\n');
}

async function exec(argv: string[], cwd: string): Promise<CommandResult> {
  const child = Bun.spawn(argv, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

export async function backupSqlite(path: string, dest: string): Promise<string> {
  const { Database } = await import('bun:sqlite');
  // VACUUM INTO writes a consistent copy from one read transaction, so writers may go on.
  const source = new Database(path, { readonly: true });
  try {
    source.run('VACUUM INTO ?', [dest]);
  } finally {
    source.close();
  }
  const copy = new Database(dest, { readonly: true });
  try {
    const rows = copy.query('PRAGMA quick_check').values();
    return rows.map(row => String(row[0])).join('; ');
  } finally {
    copy.close();
  }
}

/** The store and pack sources, read with the engine's own code and env, as the CLI reads them. */
async function readInstall(
  checkout: string
): Promise<{ store: Store; discoverSources: () => Promise<WorkflowSource[]> }> {
  const { loadArchonEnv } = await import('@archon/paths/env-loader');
  const { getArchonHome } = await import('@archon/paths');
  // Loaded into this process only: the commands it runs load the env files themselves.
  loadArchonEnv(checkout);
  let store: Store;
  try {
    const { loadOpenedStoreKind } = await import('@archon/core/config/store-selection');
    const kind = await loadOpenedStoreKind();
    const { getSqliteDbPath } = await import('@archon/core/db/connection');
    store =
      kind === 'sqlite'
        ? { kind, path: getSqliteDbPath() }
        : kind === 'postgresql'
          ? { kind }
          : {
              kind: 'unknown',
              error: 'the install uses the file store, which has no install hold',
            };
  } catch (error) {
    store = { kind: 'unknown', error: (error as Error).message };
  }
  const discoverSources = async (): Promise<WorkflowSource[]> => {
    const { readOnBindings } = await import('@archon/core/workflows/trigger-files');
    const bindings = await readOnBindings(join(getArchonHome(), 'triggers'));
    return bindings.flatMap(({ binding }) =>
      binding.launch.discoveryCwd
        ? [{ source: binding.launch.discoveryCwd, cwd: binding.launch.cwd }]
        : []
    );
  };
  return { store, discoverSources };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      ref: { type: 'string' },
      remote: { type: 'string', default: 'origin' },
      checkout: { type: 'string' },
      'backup-dir': { type: 'string' },
      'workflow-source': { type: 'string', multiple: true, default: [] },
      'wait-minutes': { type: 'string', default: '60' },
      'database-backed-up': { type: 'boolean', default: false },
    },
  });
  // Real path, so `archon` on PATH, which resolves through links, compares with it.
  const checkout = realpathSync(resolve(values.checkout ?? join(import.meta.dir, '..')));
  const waitMinutes = Number(values['wait-minutes']);
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0)
    throw new Error(`--wait-minutes takes a number of minutes, got '${values['wait-minutes']}'`);
  const { store, discoverSources } = await readInstall(checkout);
  const { getArchonHome } = await import('@archon/paths');
  const cli = join(checkout, 'packages', 'cli', 'src', 'cli.ts');
  const report = await updateInstall(
    {
      checkout,
      dryRun: values['dry-run'],
      remote: values.remote,
      ref: values.ref,
      backupDir: resolve(values['backup-dir'] ?? join(getArchonHome(), 'backups')),
      waitMinutes,
      pollSeconds: 30,
      restartSeconds: 120,
      databaseBackedUp: values['database-backed-up'],
      workflowSources: values['workflow-source'].map(source => resolve(source)),
    },
    {
      exec,
      archon: (...args) => [process.execPath, cli, ...args],
      store,
      discoverSources,
      backupSqlite,
      archonOnPath: () => {
        const found = Bun.which('archon');
        return found ? realpathSync(found) : null;
      },
      sleep: ms => Bun.sleep(ms),
      now: () => new Date(),
    }
  );
  console.log(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
