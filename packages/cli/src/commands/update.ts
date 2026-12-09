/**
 * `archon update`: update an install that runs from a source checkout without breaking
 * running work. It holds new starts, waits for live runs to finish on their own, backs up
 * the database, fast-forwards the checkout, installs dependencies, checks the install on the
 * new code, waits for the wake job to come back on it, and lifts only the hold it set, only
 * when every step passed. Any other install kind is refused before anything is read, with
 * what to run instead.
 *
 * Holds, runs, the wake job and the processes to restart are read in-process through the
 * engine's own functions. The checks run the checkout's new CLI as subprocesses: their exit
 * code decides the step, their output is evidence only. The update cancels nothing, deletes
 * nothing, and writes nothing but the hold and the backup file; its report is printed, never
 * stored.
 */
import { realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { InstallKind } from '@archon/paths/install-kind';
import type { WakeJob } from './wake-schedule';
import { validateFlags } from '../utils/command-flags';
import { writeStdout } from '../utils/stdout';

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

/** A process on this host that keeps the code it loaded; the update names it and never stops it. */
export type Restart = { kind: 'serve'; pid: number; port: number } | { kind: 'watch'; pid: number };

export interface UpdateReport {
  ok: boolean;
  dryRun: boolean;
  installKind: 'source';
  checkout: string;
  from: string;
  /** The commit the checkout is moved to, null when the target did not resolve. */
  target: string | null;
  /** `--ref`, or the upstream of the checkout's branch. */
  targetRef: string | null;
  hold: {
    /** The install hold set before this update; it is never lifted here. */
    before: InstallHold | null;
    /** The hold this update set, recognised at the lift by its `setAt`. */
    setByThisUpdate: InstallHold | null;
    liftedByThisUpdate: boolean;
  };
  steps: Step[];
  /** What the operator restarts by hand: the engine has no supported restart for these. */
  restart: Restart[];
  message: string;
}

/** Any install kind but source: nothing was read or changed. */
export interface UpdateRefusal {
  ok: false;
  installKind: Exclude<InstallKind, 'source'>;
  /** The commands that update this kind of install, in order. */
  instead: string[];
  message: string;
}

export type UpdateResult = UpdateReport | UpdateRefusal;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Store = { kind: 'sqlite'; path: string } | { kind: 'postgresql' };

/** A workflow source to validate, in the project its binding launches in. */
export interface WorkflowSource {
  source: string;
  cwd: string;
}

export interface UpdateOptions {
  /** The checkout this CLI runs from (`runningCheckout`). */
  checkout: string;
  dryRun: boolean;
  /** Defaults to the upstream of the checkout's branch. */
  ref?: string;
  backupDir: string;
  waitMinutes: number;
  pollSeconds: number;
  restartSeconds: number;
  /** PostgreSQL only: the operator took a backup the update cannot take. */
  databaseBackedUp: boolean;
  workflowSources: string[];
}

/**
 * Everything the update reads and writes outside the checkout's git and the subprocesses.
 * There is no operation that cancels, abandons or deletes a run.
 */
export interface UpdateDeps {
  /** Run a command; never throws for a nonzero exit. */
  exec(argv: string[], cwd: string): Promise<CommandResult>;
  /** The Archon CLI of the checkout being updated, so checks run the code just installed. */
  archon: (...args: string[]) => string[];
  store: Store;
  holds: {
    /** The install hold set now, or null. */
    current(): Promise<InstallHold | null>;
    /** Hold the install; a hold already set is kept as it is (`alreadySet`). */
    set(): Promise<{ hold: InstallHold; alreadySet: boolean }>;
    /**
     * Lift the install hold only while it is the one set at `setAt`, and drain what it kept.
     * `drainFailures` names each drain that failed, with what to run.
     */
    liftIfSetAt(setAt: string): Promise<{ lifted: boolean; drainFailures: string[] }>;
  };
  /** Live run ids (a start a hold keeps is not live), and how many runs are paused. */
  runs(): Promise<{ live: string[]; paused: number }>;
  wakeJob(): Promise<WakeJob>;
  /** `archon serve` and a hand-started wake watch running on this host. */
  services(): Promise<Restart[]>;
  /** The pack sources the install's trigger files name. */
  discoverSources(): Promise<WorkflowSource[]>;
  /** Copy the SQLite database to `dest` and return its `quick_check` verdict. */
  backupSqlite(path: string, dest: string): Promise<string>;
  /** Where `archon` on PATH resolves, or null when it is not on PATH. */
  archonOnPath(): string | null;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

/** The flags of one update; the checkout comes from the install (`UpdateEntry`). */
export type UpdateFlags = Omit<UpdateOptions, 'checkout'>;

/**
 * How the update reaches the install. Only a source install has a checkout and an engine to
 * open, so any other kind cannot reach either.
 */
export type UpdateEntry =
  | { installKind: 'source'; checkout: string; connect(): Promise<UpdateDeps> }
  | { installKind: Exclude<InstallKind, 'source'> };

/** Thrown to end the update at a step; the report records it. */
class StepFailure extends Error {}

const OUTPUT_TAIL_LINES = 40;
// A `--json` check prints its report on one line, so lines alone do not bound the tail.
const OUTPUT_TAIL_CHARS = 4000;

function tail(result: CommandResult): string {
  const text = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  return text.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n').slice(-OUTPUT_TAIL_CHARS);
}

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const RUNNING_WORK =
  'https://archon.diy/getting-started/updating/#update-without-breaking-running-work';
const RELEASE_FOLLOW_UP = [
  'archon provider add <the providers you use>',
  'archon plugin update coleam00/Archon/plugins/forge-github   # if you installed it',
];

/** What to run on an install `archon update` does not update. */
export function refusal(
  installKind: Exclude<InstallKind, 'source'>,
  platform: NodeJS.Platform = process.platform
): UpdateRefusal {
  const notSource = 'archon update updates a source checkout only.';
  switch (installKind) {
    case 'docker':
      return {
        ok: false,
        installKind,
        instead: ['docker compose pull', 'docker compose up -d'],
        message: `This Archon runs in Docker; ${notSource} From the directory that holds your docker-compose.yml, pull the new image and recreate the container. A Compose deployment that builds from the repository updates as https://archon.diy/deployment/docker/#update says.`,
      };
    case 'homebrew':
      return {
        ok: false,
        installKind,
        instead: ['brew update', 'brew upgrade archon', ...RELEASE_FOLLOW_UP],
        message: `Homebrew installed this Archon; ${notSource} Upgrade it with Homebrew, then reinstall the providers you use. To keep running work safe, first follow ${RUNNING_WORK}`,
      };
    case 'quick-installer':
      return {
        ok: false,
        installKind,
        instead: [
          platform === 'win32'
            ? 'irm https://archon.diy/install.ps1 | iex'
            : 'curl -fsSL https://archon.diy/install | bash',
          ...RELEASE_FOLLOW_UP,
        ],
        message: `The quick installer installed this Archon; ${notSource} Run the installer again, then reinstall the providers you use. To keep running work safe, first follow ${RUNNING_WORK}`,
      };
  }
}

function emptyReport(options: UpdateOptions): UpdateReport {
  return {
    ok: false,
    dryRun: options.dryRun,
    installKind: 'source',
    checkout: options.checkout,
    from: '',
    target: null,
    targetRef: options.ref ?? null,
    hold: { before: null, setByThisUpdate: null, liftedByThisUpdate: false },
    steps: [],
    restart: [],
    message: '',
  };
}

/** One update: each step records itself in the report, and a failed step throws `StepFailure`. */
class Update {
  readonly report: UpdateReport;
  private sources: WorkflowSource[] = [];
  private wake: WakeJob = { installed: false };

  constructor(
    private readonly options: UpdateOptions,
    private readonly deps: UpdateDeps
  ) {
    this.report = emptyReport(options);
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
      const failed = this.report.steps.filter(entry => entry.status === 'failed');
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
    // An engine read that throws ends the update like a failed step, so the report, and what
    // it says about the hold, is always printed.
    if (!(error instanceof StepFailure)) this.step('unexpected', 'failed', errorText(error));
    const { hold } = this.report;
    let holdNote = '';
    if (hold.setByThisUpdate && !hold.liftedByThisUpdate)
      holdNote =
        ' The hold this update set is still set: fix the failure, then lift it with `archon hold lift` (an update run again keeps it, as it did not set it).';
    else if (hold.before) holdNote = ` The hold set by ${hold.before.setBy} stays set.`;
    const reason = error instanceof StepFailure ? error.message : this.report.steps.at(-1)?.summary;
    this.report.message = `Update stopped: ${reason}.${holdNote}`;
    return this.report;
  }

  private step(name: string, status: StepStatus, summary: string, output?: string): void {
    this.report.steps.push({ name, status, summary, ...(output ? { output } : {}) });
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

  /** The upstream of the checkout's branch; a detached HEAD or a branch without one is refused. */
  private async upstream(): Promise<string> {
    const result = await this.git(
      'rev-parse',
      '--abbrev-ref',
      '--symbolic-full-name',
      '@{upstream}'
    );
    if (result.code !== 0)
      this.fail(
        'preflight',
        'the checkout is on no branch with an upstream; name the target with --ref',
        tail(result)
      );
    return result.stdout.trim();
  }

  /** Reads only, so a refusal here leaves the install as it was. Returns the target, or undefined when already there. */
  private async preflight(): Promise<string | undefined> {
    const { options, report, deps } = this;
    report.from = await this.gitOut('preflight', 'rev-parse', 'HEAD');
    const dirty = await this.gitOut('preflight', 'status', '--porcelain');
    if (dirty)
      this.fail(
        'preflight',
        'the checkout has local changes; commit or move them, then run the update again',
        dirty
      );
    const targetRef = options.ref ?? (await this.upstream());
    report.targetRef = targetRef;
    if (!options.dryRun) await this.gitOut('preflight', 'fetch', '--quiet');
    const target = await this.gitOut('preflight', 'rev-parse', '--verify', `${targetRef}^{commit}`);
    report.target = target;
    if ((await this.git('merge-base', '--is-ancestor', report.from, target)).code !== 0)
      this.fail('preflight', `${targetRef} is not a fast-forward of the checkout's ${report.from}`);
    if (deps.store.kind === 'postgresql' && !options.databaseBackedUp && !options.dryRun)
      this.fail(
        'preflight',
        'the install uses PostgreSQL, which the update does not back up: take a backup with pg_dump or your provider, then run again with --database-backed-up'
      );
    this.sources = await this.readSources();
    report.hold.before = await deps.holds.current();
    const runs = await deps.runs();
    this.wake = await deps.wakeJob();
    report.restart = await deps.services();
    this.step('preflight', 'done', this.describeInstall(runs, target).join('; '));
    return report.from === target ? undefined : target;
  }

  private async readSources(): Promise<WorkflowSource[]> {
    let discovered: WorkflowSource[];
    try {
      discovered = await this.deps.discoverSources();
    } catch (error) {
      return this.fail('preflight', `the trigger files did not read: ${errorText(error)}`);
    }
    return [
      ...this.options.workflowSources.map(source => ({ source, cwd: this.options.checkout })),
      ...discovered,
    ].filter(
      (entry, index, all) =>
        all.findIndex(other => other.source === entry.source && other.cwd === entry.cwd) === index
    );
  }

  private describeInstall(runs: { live: string[]; paused: number }, target: string): string[] {
    const { report, deps, wake, sources, options } = this;
    const from = report.from.slice(0, 12);
    const onPath = deps.archonOnPath();
    let path = `archon on PATH runs ${onPath}, not this checkout`;
    if (onPath === null) path = 'archon is not on PATH';
    else if (onPath.startsWith(join(options.checkout, 'packages', 'cli')))
      path = 'archon on PATH runs this checkout';
    const before = report.hold.before;
    return [
      report.from === target
        ? `already at ${report.targetRef} (${from})`
        : `${from} -> ${report.targetRef} (${target.slice(0, 12)})`,
      options.dryRun ? 'dry run: no fetch, target read from local refs' : 'fetched',
      `store ${deps.store.kind === 'sqlite' ? `sqlite at ${deps.store.path}` : deps.store.kind}`,
      before ? `hold already set by ${before.setBy} at ${before.setAt}` : 'no hold set',
      `${runs.live.length} live run(s), ${runs.paused} paused`,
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
      before ? `keep the hold ${before.setBy} set; this update will not lift it` : 'hold new starts'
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
    this.step('fast-forward', 'planned', `git fetch; git merge --ff-only ${report.targetRef}`);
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
        : 'lift the hold this update set, only when every step passed'
    );
  }

  /** `set` keeps a hold that is already set and says so, so ownership is decided by the same write that would take it. */
  private async hold(): Promise<void> {
    const { hold, alreadySet } = await this.deps.holds.set();
    const report = this.report.hold;
    if (alreadySet) {
      report.before = hold;
      this.step(
        'hold',
        'skipped',
        `the hold set by ${hold.setBy} at ${hold.setAt} stays; this update will not lift it`
      );
      return;
    }
    report.before = null;
    report.setByThisUpdate = hold;
    this.step('hold', 'done', 'new starts are held');
  }

  private async waitForQuiet(): Promise<void> {
    const { options, deps } = this;
    const deadline = deps.now().getTime() + options.waitMinutes * 60_000;
    for (;;) {
      const { live, paused } = await deps.runs();
      if (live.length === 0) {
        const pausedNote =
          paused > 0 ? `; ${paused} paused run(s) stay paused and continue after the update` : '';
        this.step('drain', 'done', `no live run${pausedNote}`);
        return;
      }
      if (deps.now().getTime() >= deadline)
        this.fail(
          'drain',
          `${live.length} run(s) still live after ${options.waitMinutes} minute(s) (${live.join(', ')}); nothing was cancelled`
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
      return this.fail('backup', `backup to ${dest} failed: ${errorText(error)}`);
    }
    if (verdict !== 'ok') this.fail('backup', `quick_check on ${dest} reported: ${verdict}`);
    this.step('backup', 'done', `${dest} (quick_check ok)`);
  }

  private async fastForward(target: string): Promise<void> {
    // A paused run can be answered and resume while the update waits; check once more right
    // before the code changes.
    if ((await this.deps.runs()).live.length > 0) await this.waitForQuiet();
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
   * The wake job's watch exits when the checkout's engine changes, and its scheduler starts
   * it again on the new code. A pass from a new process after the install proves it.
   */
  private async wakeRestart(installedAt: Date): Promise<void> {
    const { wake, deps, options } = this;
    if (!wake.installed) return;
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
      const job = await deps.wakeJob();
      const pass = job.installed ? job.lastPass : undefined;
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
    const { lifted, drainFailures } = await this.deps.holds.liftIfSetAt(hold.setByThisUpdate.setAt);
    if (!lifted) {
      this.step(
        'lift',
        'skipped',
        'the install hold is no longer the one this update set; it stays'
      );
      return;
    }
    hold.liftedByThisUpdate = true;
    if (drainFailures.length > 0)
      this.fail(
        'lift',
        'the hold is lifted, but a host did not drain; run the command it names',
        drainFailures.join('\n')
      );
    this.step('lift', 'done', 'the hold this update set is lifted');
  }
}

/** Refuse any install but source before anything is read, then update the source install. */
export async function updateInstall(flags: UpdateFlags, entry: UpdateEntry): Promise<UpdateResult> {
  if (entry.installKind !== 'source') return refusal(entry.installKind);
  const options = { ...flags, checkout: entry.checkout };
  let deps: UpdateDeps;
  try {
    deps = await entry.connect();
  } catch (error) {
    // Nothing was changed: the store or the engine did not open.
    const report = emptyReport(options);
    report.steps.push({ name: 'preflight', status: 'failed', summary: errorText(error) });
    report.message = `Update stopped: ${errorText(error)}.`;
    return report;
  }
  return new Update(options, deps).run();
}

function restartLine(restart: Restart): string {
  return restart.kind === 'serve'
    ? `archon serve (pid ${restart.pid}, port ${restart.port}) keeps the code it loaded: restart it with whatever supervises it.`
    : `A wake watch you started (pid ${restart.pid}) keeps the code it loaded: restart it.`;
}

export function renderResult(result: UpdateResult): string {
  if (result.installKind !== 'source')
    return [result.message, 'Run instead:', ...result.instead.map(line => `  ${line}`)].join('\n');
  const mark: Record<StepStatus, string> = {
    done: 'ok',
    failed: 'FAILED',
    skipped: 'skipped',
    planned: 'plan',
  };
  const lines = [`Archon update of ${result.checkout}${result.dryRun ? ' (dry run)' : ''}`];
  for (const entry of result.steps) {
    lines.push(`  ${mark[entry.status].padEnd(8)}${entry.name}: ${entry.summary}`);
    if (entry.status === 'failed' && entry.output)
      lines.push(...entry.output.split('\n').map(line => `            ${line}`));
  }
  for (const restart of result.restart) lines.push(`  restart ${restartLine(restart)}`);
  if (result.steps.some(entry => entry.name === 'fast-forward' && entry.status === 'done'))
    lines.push(
      '  restart Other archon processes you started, such as `workflow attention --watch`, keep the code they loaded: restart them.'
    );
  lines.push(result.message);
  return lines.join('\n');
}

const UPDATE_FLAGS = [
  'dry-run',
  'ref',
  'backup-dir',
  'workflow-source',
  'wait-minutes',
  'database-backed-up',
];

/** The checkout this CLI runs from: the repository root above `packages/cli`. */
export function runningCheckout(): string {
  // Real path, so `archon` on PATH, which resolves through links, compares with it.
  return realpathSync(resolve(import.meta.dir, '..', '..', '..', '..'));
}

export function parseUpdateFlags(values: Record<string, unknown>, archonHome: string): UpdateFlags {
  validateFlags(values, UPDATE_FLAGS);
  const text = (name: string) => (typeof values[name] === 'string' ? values[name] : undefined);
  const waitMinutes = Number(text('wait-minutes') ?? '60');
  if (!Number.isFinite(waitMinutes) || waitMinutes < 0)
    throw new Error(`--wait-minutes takes a number of minutes, got '${text('wait-minutes')}'`);
  const source = text('workflow-source');
  return {
    dryRun: values['dry-run'] === true,
    ref: text('ref'),
    backupDir: resolve(text('backup-dir') ?? join(archonHome, 'backups')),
    waitMinutes,
    pollSeconds: 30,
    restartSeconds: 120,
    databaseBackedUp: values['database-backed-up'] === true,
    workflowSources: source === undefined ? [] : [resolve(source)],
  };
}

export async function updateCommand(
  json: boolean,
  flags: UpdateFlags,
  entry: UpdateEntry
): Promise<number> {
  const result = await updateInstall(flags, entry);
  await writeStdout(json ? `${JSON.stringify(result, null, 2)}\n` : `${renderResult(result)}\n`);
  return result.ok ? 0 : 1;
}
