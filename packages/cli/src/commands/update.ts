/**
 * `archon update`: update an install that runs from a source checkout without breaking
 * running work. It holds new starts, waits for live runs to finish on their own, backs up
 * the database, fast-forwards the checkout, installs dependencies, checks the install on the
 * new code, waits for the wake job to pass again on it, and lifts only the hold it set, only
 * when every step passed. Any other install kind is refused before anything is read, with
 * what to run instead.
 *
 * Preflight and a dry run only read: the store is open read-only, and git fetches objects
 * without moving a ref. The install is opened for writes (`openForWrites`) only once
 * preflight passed and this is no dry run. Holds, runs and the wake job are read in-process
 * through the engine's own functions. The checks run the checkout's new CLI as subprocesses:
 * their exit code decides the step, their output is evidence only. The update cancels
 * nothing, deletes nothing, and writes nothing but the hold and the backup file; its report
 * is printed, never stored.
 */
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

/**
 * What keeps the code it loaded after the update; the update names it and never stops it.
 * `serve` is the server this home records. `hand-started` is every other archon process an
 * operator started, such as `workflow wake --watch`: nothing records each of them, so the
 * report always names them as a class.
 */
export type Restart = { kind: 'serve'; pid: number; port: number } | { kind: 'hand-started' };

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
    /** The hold this update set; the lift recognises it by the set id `setHold` returned. */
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

/** The store; `exists` is false for a SQLite database no Archon process has created yet. */
export type Store = { kind: 'sqlite'; path: string; exists: boolean } | { kind: 'postgresql' };

/** A workflow source to validate, in the project its binding launches in. */
export interface WorkflowSource {
  source: string;
  cwd: string;
}

export interface LiveRuns {
  /** Running and pending runs; a start a hold keeps is not live. */
  live: string[];
  paused: number;
}

export interface UpdateOptions {
  /** The checkout this CLI runs from (`runningCheckout`). */
  checkout: string;
  dryRun: boolean;
  /** A commit this checkout knows; defaults to the upstream of the checkout's branch. */
  ref?: string;
  backupDir: string;
  waitMinutes: number;
  pollSeconds: number;
  restartSeconds: number;
  /** PostgreSQL only: the operator took a backup the update cannot take. */
  databaseBackedUp: boolean;
  workflowSources: string[];
}

/** The writes the update makes on the install, open only after preflight passed. */
export interface InstallWrites {
  /** Hold the install; a hold already set is kept as it is (`alreadySet`). */
  setHold(): Promise<
    | { hold: InstallHold; alreadySet: true }
    | { hold: InstallHold; alreadySet: false; setId: string }
  >;
  /** Lift the install hold only while it is the set `setHold` named `setId`; true when lifted. */
  liftIfSet(setId: string): Promise<boolean>;
  /** Start what the lifted hold kept; returns what to run for each drain that failed. */
  startHeld(): Promise<string[]>;
}

/**
 * Everything the update reads and writes outside the checkout's git and the subprocesses.
 * The reads go through the store opened read-only; `openForWrites` reopens it for writes.
 * There is no operation that cancels, abandons or deletes a run.
 */
export interface UpdateDeps {
  /** Run a command, with `env` added to this process's; never throws for a nonzero exit. */
  exec(argv: string[], cwd: string, env?: Record<string, string>): Promise<CommandResult>;
  /** The Archon CLI of the checkout being updated, so checks run the code just installed. */
  archon: (...args: string[]) => string[];
  store: Store;
  /** The install hold set now, or null. */
  currentHold(): Promise<InstallHold | null>;
  runs(): Promise<LiveRuns>;
  wakeJob(): Promise<WakeJob>;
  /** `archon serve`, when this home records one that runs. */
  services(): Promise<Restart[]>;
  /** The pack sources the install's trigger files name. */
  discoverSources(): Promise<WorkflowSource[]>;
  openForWrites(): Promise<InstallWrites>;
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
 * open, so any other kind cannot reach either. `invokedFrom` is the directory the CLI loaded
 * its environment from; it must be the checkout, so this process and the checks it runs
 * there read the same install.
 */
export type UpdateEntry =
  | {
      installKind: 'source';
      checkout: string;
      invokedFrom: string;
      connect(): Promise<UpdateDeps>;
    }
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
        instead: [
          'docker compose pull && docker compose up -d   # Compose, from the directory with your docker-compose.yml',
          'docker pull ghcr.io/coleam00/archon:latest   # docker run: then remove the container and run it again with the same options',
        ],
        message: `This Archon runs in Docker; ${notSource} Pull the new image and recreate the container from it; a restart alone keeps the old image. A Compose deployment that builds from the repository updates as https://archon.diy/deployment/docker/#update says.`,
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

/** The commit to move to, and for the upstream, where `fast-forward` fetches it from. */
interface Target {
  sha: string;
  upstream?: { remote: string; remoteRef: string };
}

/** One update: each step records itself in the report, and a failed step throws `StepFailure`. */
class Update {
  readonly report: UpdateReport;
  private sources: WorkflowSource[] = [];
  private wake: WakeJob = { installed: false };
  private writes: InstallWrites | undefined;
  /** The set id of the hold this update set; the lift compares it, nothing else. */
  private setId: string | undefined;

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
      return await this.lift(`Updated to ${this.report.targetRef} (${target.sha.slice(0, 12)})`);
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
    const { hold, steps, target } = this.report;
    const mine = hold.setByThisUpdate !== null && !hold.liftedByThisUpdate;
    const kept = hold.before ? ` The hold set by ${hold.before.setBy} stays set.` : '';
    let next = kept;
    if (steps.some(step => step.name === 'fast-forward' && step.status === 'done'))
      // The checkout moved: finish the update by hand before anything reopens starts.
      next = ` The checkout is at ${target?.slice(0, 12)}, but the update did not finish. Fix the failure, then run in the checkout: ${this.remaining().join('; ')}.${
        mine ? ' Once each passes, lift the hold this update set with `archon hold lift`.' : kept
      }`;
    else if (mine)
      next =
        ' The checkout was not changed, and the hold this update set is still set: fix the failure, lift the hold with `archon hold lift`, then run `archon update` again.';
    const reason = error instanceof StepFailure ? error.message : steps.at(-1)?.summary;
    this.report.message = `Update stopped: ${reason}.${next}`;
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
    return this.checked(name, args, await this.git(...args));
  }

  private checked(name: string, args: string[], result: CommandResult): string {
    if (result.code !== 0)
      this.fail(name, `git ${args.join(' ')} exited ${result.code}`, tail(result));
    return result.stdout.trim();
  }

  /** Whether the checkout has local changes; `--no-optional-locks` keeps git from refreshing its index. */
  private dirty(name: string): Promise<string> {
    return this.gitOut(name, '--no-optional-locks', 'status', '--porcelain');
  }

  /**
   * Reads only: a refusal here leaves the install, the checkout and its refs as they were.
   * The checks that need no network come before the fetch. Returns the target, or undefined
   * when the checkout is already there.
   */
  private async preflight(): Promise<Target | undefined> {
    const { options, report, deps } = this;
    report.from = await this.gitOut('preflight', 'rev-parse', 'HEAD');
    const dirty = await this.dirty('preflight');
    if (dirty)
      this.fail(
        'preflight',
        'the checkout has local changes; commit or move them, then run the update again',
        dirty
      );
    if (deps.store.kind === 'postgresql' && !options.databaseBackedUp && !options.dryRun)
      this.fail(
        'preflight',
        'the install uses PostgreSQL, which the update does not back up: take a backup with pg_dump or your provider, then run again with --database-backed-up'
      );
    this.wake = await deps.wakeJob();
    if (this.wake.installed && !this.wake.registered)
      this.fail(
        'preflight',
        `the wake job is installed but the scheduler has not loaded it (${this.wake.path}), so nothing would run it on the new code: load it with archon workflow wake schedule install, or remove it, then run the update again`
      );
    this.sources = await this.readSources();
    const target = await this.resolveTarget();
    report.target = target.sha;
    report.hold.before = await deps.currentHold();
    const runs = await deps.runs();
    report.restart = [...(await deps.services()), { kind: 'hand-started' }];
    this.step('preflight', 'done', this.describeInstall(runs, target.sha).join('; '));
    return report.from === target.sha ? undefined : target;
  }

  /**
   * The target, checked to be a fast-forward of the checkout. `--ref` names a commit this
   * checkout knows; a dry run reads the upstream's local ref. Otherwise the upstream is read
   * from its remote: `ls-remote` names its commit, and its objects are fetched into a scratch
   * object directory that borrows the checkout's (`inQuarantine`), so a refusal leaves no
   * object, ref or `FETCH_HEAD` behind. `fast-forward` fetches it into the checkout.
   */
  private async resolveTarget(): Promise<Target> {
    const { options, report } = this;
    if (options.ref !== undefined) {
      report.targetRef = options.ref;
      const known = await this.git('rev-parse', '--verify', '--quiet', `${options.ref}^{commit}`);
      if (known.code !== 0)
        this.fail(
          'preflight',
          `${options.ref} is not a commit this checkout knows; fetch it first, then run the update again`
        );
      return this.fastForwardOf({ sha: known.stdout.trim() });
    }
    const noUpstream =
      'the checkout is on no branch with an upstream; name a commit it knows with --ref';
    const branch = await this.git('symbolic-ref', '--quiet', 'HEAD');
    if (branch.code !== 0) this.fail('preflight', noUpstream);
    const upstream = await this.gitOut(
      'preflight',
      'for-each-ref',
      '--format=%(upstream:remotename)%00%(upstream:remoteref)',
      branch.stdout.trim()
    );
    const [remote, remoteRef] = upstream.split('\0');
    if (!remote || !remoteRef) return this.fail('preflight', noUpstream);
    report.targetRef = `${remote}/${remoteRef.replace(/^refs\/heads\//, '')}`;
    if (options.dryRun)
      return this.fastForwardOf({
        sha: await this.gitOut('preflight', 'rev-parse', '--verify', '@{upstream}^{commit}'),
        upstream: { remote, remoteRef },
      });
    const listed = await this.gitOut('preflight', 'ls-remote', '--exit-code', remote, remoteRef);
    const sha = listed
      .split('\n')
      .map(line => line.split('\t'))
      .find(([, ref]) => ref === remoteRef)?.[0];
    if (!sha) return this.fail('preflight', `${remote} has no ${remoteRef}`);
    return this.inQuarantine(async env => {
      const fetch = [
        'fetch',
        '--quiet',
        '--no-write-fetch-head',
        '--no-auto-maintenance',
        '--refmap=',
        remote,
        remoteRef,
      ];
      this.checked(
        'preflight',
        fetch,
        await this.deps.exec(['git', ...fetch], this.options.checkout, env)
      );
      return this.fastForwardOf({ sha, upstream: { remote, remoteRef } }, env);
    });
  }

  /** `target`, refused unless the checkout's HEAD is its ancestor. */
  private async fastForwardOf(target: Target, env?: Record<string, string>): Promise<Target> {
    const { report } = this;
    const args = ['merge-base', '--is-ancestor', report.from, target.sha];
    if ((await this.deps.exec(['git', ...args], this.options.checkout, env)).code !== 0)
      this.fail(
        'preflight',
        `${report.targetRef} is not a fast-forward of the checkout's ${report.from}`
      );
    return target;
  }

  /**
   * Run git with a scratch object directory that reads the checkout's objects as alternates:
   * what git writes lands in the scratch directory, which is removed afterwards.
   */
  private async inQuarantine<T>(read: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const objects = join(
      await this.gitOut('preflight', 'rev-parse', '--path-format=absolute', '--git-common-dir'),
      'objects'
    );
    const scratch = await mkdtemp(join(tmpdir(), 'archon-update-objects-'));
    try {
      return await read({
        GIT_OBJECT_DIRECTORY: scratch,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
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

  private describeInstall(runs: LiveRuns, target: string): string[] {
    const { report, deps, wake, sources, options } = this;
    const from = report.from.slice(0, 12);
    const onPath = deps.archonOnPath();
    let path = `archon on PATH runs ${onPath}, not this checkout`;
    if (onPath === null) path = 'archon is not on PATH';
    else if (onPath.startsWith(join(options.checkout, 'packages', 'cli')))
      path = 'archon on PATH runs this checkout';
    const before = report.hold.before;
    const { store } = deps;
    return [
      report.from === target
        ? `already at ${report.targetRef} (${from})`
        : `${from} -> ${report.targetRef} (${target.slice(0, 12)})`,
      options.ref !== undefined
        ? 'target read from local refs'
        : options.dryRun
          ? 'dry run: no fetch, target read from local refs'
          : 'upstream read from the remote',
      store.kind === 'sqlite'
        ? `store sqlite at ${store.path}${store.exists ? '' : ' (no database yet)'}`
        : 'store postgresql',
      before ? `hold already set by ${before.setBy} at ${before.setAt}` : 'no hold set',
      `${runs.live.length} live run(s), ${runs.paused} paused`,
      sources.length > 0
        ? `pack sources to validate: ${sources.map(entry => entry.source).join(', ')}`
        : 'no pack source beyond the checkout',
      wake.installed ? 'wake job installed' : 'no wake job',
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
    this.step('fast-forward', 'planned', `git merge --ff-only ${report.targetRef}`);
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
      wake.installed
        ? 'wait for a successful pass of the wake job on the new code (its watch exits when the engine changes)'
        : 'no wake job to restart'
    );
    this.step(
      'lift',
      'planned',
      before
        ? 'leave the hold set: this update did not set it'
        : 'lift the hold this update set, only when every step passed, and start what it kept'
    );
  }

  /** `setHold` keeps a hold that is already set and says so, so ownership is decided by the same write that would take it. */
  private async hold(): Promise<void> {
    this.writes = await this.deps.openForWrites();
    const set = await this.writes.setHold();
    const { hold } = set;
    const report = this.report.hold;
    if (set.alreadySet) {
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
    this.setId = set.setId;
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

  private async fastForward(target: Target): Promise<void> {
    // A paused run can be answered and resume while the update waits; check once more right
    // before the code changes.
    if ((await this.deps.runs()).live.length > 0) await this.waitForQuiet();
    if (await this.dirty('fast-forward'))
      this.fail('fast-forward', 'the checkout changed while the update waited; nothing was merged');
    // The upstream's remote-tracking ref moves now, with the checkout, not in preflight.
    if (target.upstream)
      await this.gitOut(
        'fast-forward',
        'fetch',
        '--quiet',
        target.upstream.remote,
        target.upstream.remoteRef
      );
    await this.gitOut('fast-forward', 'merge', '--ff-only', '--quiet', target.sha);
    this.step('fast-forward', 'done', `now at ${target.sha.slice(0, 12)}`);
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

  /** The checks, each with the step name and summary it records: the command it runs, and where. */
  private checkList(): { name: string; summary: string; args: string[]; cwd: string }[] {
    const { checkout } = this.options;
    return [
      { name: 'doctor', summary: 'archon doctor', args: ['doctor'], cwd: checkout },
      {
        name: 'trigger-check',
        summary: 'archon trigger check',
        args: ['trigger', 'check', '--json'],
        cwd: checkout,
      },
      {
        name: 'validate',
        summary: 'archon validate workflows, in the checkout',
        args: ['validate', 'workflows', '--json'],
        cwd: checkout,
      },
      ...this.sources.map(({ source, cwd }) => ({
        name: 'validate',
        summary: `archon validate workflows --workflow-source ${source}, in ${cwd}`,
        args: ['validate', 'workflows', '--workflow-source', source, '--json'],
        cwd,
      })),
    ];
  }

  /** Every check runs, so one report names every failure; any failure keeps the hold. */
  private async checks(): Promise<void> {
    for (const { name, summary, args, cwd } of this.checkList()) {
      const result = await this.deps.exec(this.deps.archon(...args), cwd);
      this.step(name, result.code === 0 ? 'done' : 'failed', summary, tail(result));
    }
  }

  /**
   * What is left to run by hand when the update stopped after the checkout moved: the install,
   * each check that did not pass, and the wake job's pass. Lifting the hold before these pass
   * would reopen starts on code nobody checked.
   */
  private remaining(): string[] {
    const passed = (name: string, summary?: string) =>
      this.report.steps.some(
        step =>
          step.name === name &&
          step.status === 'done' &&
          (summary === undefined || step.summary === summary)
      );
    return [
      ...(passed('install') ? [] : ['bun install --frozen-lockfile']),
      ...this.checkList()
        .filter(check => !passed(check.name, check.summary))
        .map(check => check.summary),
      ...(this.wake.installed && !passed('wake-restart')
        ? [
            'archon workflow wake schedule status, until it shows a successful pass after the update',
          ]
        : []),
    ];
  }

  /**
   * The wake job's watch exits when the checkout's engine changes, and its scheduler starts
   * it again on the new code. A successful wake pass (`lastWakePass`), recorded after the install by a process
   * other than the one before, proves it; a failed pass keeps the update waiting for one.
   */
  private async wakeRestart(installedAt: Date): Promise<void> {
    const { deps, options } = this;
    if (!this.wake.installed) return;
    const before = this.wake.lastPass?.pid;
    const deadline = installedAt.getTime() + options.restartSeconds * 1000;
    let seen = 'no wake pass from a restarted wake watch';
    for (;;) {
      const job = await deps.wakeJob();
      // A completed wake pass, not just any record: retention can record before the first one.
      const pass = job.installed && job.registered ? job.lastWakePass : undefined;
      if (pass && pass.pid !== before && Date.parse(pass.at) >= installedAt.getTime()) {
        if (pass.ok) {
          this.step('wake-restart', 'done', `the wake job passes again as pid ${pass.pid}`);
          return;
        }
        seen = `the restarted wake watch (pid ${pass.pid}) failed its wake pass at ${pass.at}`;
      }
      if (deps.now().getTime() >= deadline) {
        this.step(
          'wake-restart',
          'failed',
          `${seen} within ${options.restartSeconds}s; check archon workflow wake schedule status`
        );
        return;
      }
      await deps.sleep(5000);
    }
  }

  /**
   * The lift is the update's last write and its commit point: once the hold is gone the
   * report says so, and a start the drain could not begin is reported after it, with what to
   * run, without calling the update failed before the lift.
   */
  private async lift(updated: string): Promise<UpdateReport> {
    const { hold } = this.report;
    const { writes, setId } = this;
    if (!hold.setByThisUpdate || !writes || setId === undefined) {
      this.step('lift', 'skipped', 'the hold was set before this update; it stays set');
      return this.finish(`${updated}.`);
    }
    if (!(await writes.liftIfSet(setId))) {
      this.step(
        'lift',
        'skipped',
        'the install hold is no longer the one this update set; it stays'
      );
      return this.finish(`${updated}.`);
    }
    hold.liftedByThisUpdate = true;
    this.step('lift', 'done', 'the hold this update set is lifted');
    let failures: string[];
    try {
      failures = await writes.startHeld();
    } catch (error) {
      failures = [
        `The hold is lifted, but starting what it kept failed: ${errorText(error)}. Run archon trigger drain --host <host> for each host this install's trigger files name.`,
      ];
    }
    if (failures.length === 0) {
      this.step('start-held', 'done', 'what the hold kept is started');
      return this.finish(`${updated}.`);
    }
    this.step(
      'start-held',
      'failed',
      'some starts the hold kept did not start',
      failures.join('\n')
    );
    this.report.message = `${updated}, and the hold this update set is lifted, but some starts it kept did not start: run what the start-held step names.`;
    return this.report;
  }
}

/** Refuse any install but source before anything is read, then update the source install. */
export async function updateInstall(flags: UpdateFlags, entry: UpdateEntry): Promise<UpdateResult> {
  if (entry.installKind !== 'source') return refusal(entry.installKind);
  const options = { ...flags, checkout: entry.checkout };
  const refused = (summary: string): UpdateReport => {
    // Nothing was changed: the install was not opened, or opened only to read.
    const report = emptyReport(options);
    report.steps.push({ name: 'preflight', status: 'failed', summary });
    report.message = `Update stopped: ${summary}.`;
    return report;
  };
  if (entry.invokedFrom !== entry.checkout)
    return refused(
      `run archon update from the checkout it updates (cd ${entry.checkout}): Archon read its settings from ${entry.invokedFrom}, where a project .archon/.env can name another database`
    );
  let deps: UpdateDeps;
  try {
    deps = await entry.connect();
  } catch (error) {
    return refused(errorText(error));
  }
  return new Update(options, deps).run();
}

function restartLine(restart: Restart): string {
  return restart.kind === 'serve'
    ? `archon serve (pid ${restart.pid}, port ${restart.port}) keeps the code it loaded: restart it with whatever supervises it.`
    : 'archon processes you started by hand, such as `workflow wake --watch` or `workflow attention --watch`, keep the code they loaded: restart them.';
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
