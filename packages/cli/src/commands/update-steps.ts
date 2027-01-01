/**
 * The steps of `archon update` that no install kind owns: hold new starts, wait for live runs,
 * back up, check, and withdraw only the hold the update set. Each step records itself in the
 * report, and a failed step throws `StepFailure`. `Update` runs them in one call around a
 * `Move`; `ImageUpdate` runs them in two, before and after the operator replaces the image.
 */
import type { InstallWrites, LiveRuns, UpdateDeps, UpdateFlags, WorkflowSource } from './update';
import { errorText, StepFailure, Steps, tail, type Check } from './update-move';
import type { ReportBase, UpdateReport } from './update-report';

/** The report every update starts from, before its kind adds its own fields. */
export function baseReport(flags: UpdateFlags): ReportBase {
  return {
    ok: false,
    dryRun: flags.dryRun,
    from: '',
    target: null,
    targetRef: flags.ref ?? null,
    upgrading: null,
    hold: { before: null, setByThisUpdate: null, withdrawnByThisUpdate: false },
    steps: [],
    recovery: null,
    restart: [],
    message: '',
  };
}

export abstract class UpdateSteps<Report extends UpdateReport> {
  protected sources: WorkflowSource[] = [];
  protected writes: InstallWrites | undefined;
  /** The set id of the hold this update set; the withdrawal compares it, nothing else. */
  protected setId: string | undefined;
  protected readonly steps: Steps;

  constructor(
    protected readonly flags: UpdateFlags,
    /** Where the checks run: the directory the CLI loaded its environment from. */
    protected readonly cwd: string,
    protected readonly deps: UpdateDeps,
    readonly report: Report
  ) {
    this.steps = new Steps(report);
  }

  /** The checks the kind adds after doctor and the trigger check. */
  protected ownChecks(): Check[] {
    return [];
  }

  protected finish(message: string): Report {
    this.report.ok = true;
    this.report.message = message;
    return this.report;
  }

  /** The update cannot back PostgreSQL up, so it asks before any write; a dry run only plans. */
  protected requireDatabaseBackup(): void {
    const { deps, flags } = this;
    if (deps.store.kind === 'postgresql' && !flags.databaseBackedUp && !flags.dryRun)
      this.steps.fail(
        'preflight',
        'the install uses PostgreSQL, which the update does not back up: take a backup with pg_dump or your provider, then run again with --database-backed-up'
      );
  }

  protected async readSources(): Promise<WorkflowSource[]> {
    let discovered: WorkflowSource[];
    try {
      discovered = await this.deps.discoverSources();
    } catch (error) {
      return this.steps.fail('preflight', `the trigger files did not read: ${errorText(error)}`);
    }
    return [
      ...this.flags.workflowSources.map(source => ({ source, cwd: this.cwd })),
      ...discovered,
    ].filter(
      (entry, index, all) =>
        all.findIndex(other => other.source === entry.source && other.cwd === entry.cwd) === index
    );
  }

  /** Preflight's lines about the install, whatever moves its code. */
  protected describeEngine(runs: LiveRuns): string[] {
    const { before, setByThisUpdate } = this.report.hold;
    const held = before ?? setByThisUpdate;
    const { store } = this.deps;
    return [
      store.kind === 'sqlite'
        ? `store sqlite at ${store.path}${store.exists ? '' : ' (no database yet)'}`
        : 'store postgresql',
      held ? `hold already set by ${held.setBy} at ${held.setAt}` : 'no hold set',
      `${runs.live.length} live run(s), ${runs.paused} paused`,
      this.sources.length > 0
        ? `pack sources to validate: ${this.sources.map(entry => entry.source).join(', ')}`
        : 'no other pack source to validate',
    ];
  }

  /** The dry run's steps before the code changes. */
  protected planHoldToBackup(): void {
    const { flags, deps, report, steps } = this;
    const { before, setByThisUpdate } = report.hold;
    steps.record(
      'hold',
      'planned',
      before
        ? `keep the hold ${before.setBy} set; this update will not withdraw it`
        : setByThisUpdate
          ? 'go on under the hold an earlier call of this update set'
          : 'hold new starts'
    );
    steps.record(
      'drain',
      'planned',
      `wait up to ${flags.waitMinutes} minute(s) for live runs to end`
    );
    steps.record(
      'backup',
      'planned',
      deps.store.kind === 'sqlite'
        ? `back up the database and the operator files into ${flags.backupDir} and run quick_check on the database copy`
        : 'PostgreSQL: needs --database-backed-up after you take a backup'
    );
  }

  protected planChecks(): void {
    for (const { name, summary } of this.checkList()) this.steps.record(name, 'planned', summary);
  }

  protected planWithdraw(): void {
    this.steps.record(
      'withdraw',
      'planned',
      this.report.hold.before
        ? 'leave the hold set: this update did not set it'
        : 'withdraw the hold this update set, only when every step passed, and start what it kept'
    );
  }

  /** `setHold` keeps a hold that is already set and says so, so ownership is decided by the same write that would take it. */
  protected async hold(): Promise<void> {
    this.writes = await this.deps.openForWrites();
    const set = await this.writes.setHold();
    const { hold } = set;
    const report = this.report.hold;
    if (set.alreadySet && hold.setId !== null && hold.setId === this.setId) {
      this.steps.record('hold', 'done', 'the hold an earlier call of this update set is still set');
      return;
    }
    if (set.alreadySet) {
      // A hold of this update's that is gone by now is not the one that is set.
      report.setByThisUpdate = null;
      this.setId = undefined;
      report.before = hold;
      this.steps.record(
        'hold',
        'skipped',
        `the hold set by ${hold.setBy} at ${hold.setAt} stays; this update will not withdraw it`
      );
      return;
    }
    report.before = null;
    report.setByThisUpdate = hold;
    this.setId = set.setId;
    this.steps.record('hold', 'done', 'new starts are held');
  }

  protected async waitForQuiet(): Promise<void> {
    const { flags, deps } = this;
    const deadline = deps.now().getTime() + flags.waitMinutes * 60_000;
    for (;;) {
      const { live, paused } = await deps.runs();
      if (live.length === 0) {
        const pausedNote =
          paused > 0 ? `; ${paused} paused run(s) stay paused and continue after the update` : '';
        this.steps.record('drain', 'done', `no live run${pausedNote}`);
        return;
      }
      if (deps.now().getTime() >= deadline)
        this.steps.fail(
          'drain',
          `${live.length} run(s) still live after ${flags.waitMinutes} minute(s) (${live.join(', ')}); nothing was cancelled`
        );
      await deps.sleep(flags.pollSeconds * 1000);
    }
  }

  /** Returns where the backup is; null on PostgreSQL, whose backup the operator took. */
  protected async backup(): Promise<string | null> {
    const { flags, deps } = this;
    if (deps.store.kind !== 'sqlite') {
      this.steps.record('backup', 'skipped', 'PostgreSQL: the operator confirmed a backup');
      return null;
    }
    let outcome: Awaited<ReturnType<UpdateDeps['backupHome']>>;
    try {
      outcome = await deps.backupHome(flags.backupDir);
    } catch (error) {
      return this.steps.fail(
        'backup',
        `backup into ${flags.backupDir} failed: ${errorText(error)}`
      );
    }
    if (!outcome.ok) return this.steps.fail('backup', outcome.refusal.message);
    // A file the install names that the backup could not copy is named, never passed over.
    const notHeld = outcome.result.notHeld.map(file => `; not held: ${file.path} (${file.reason})`);
    this.steps.record(
      'backup',
      'done',
      `${outcome.result.path} (quick_check ok)${notHeld.join('')}`
    );
    return outcome.result.path;
  }

  /** The checks, each with the step name and summary it records: the command it runs, and where. */
  protected checkList(): Check[] {
    const { cwd } = this;
    return [
      { name: 'doctor', summary: 'archon doctor', args: ['doctor'], cwd },
      {
        name: 'trigger-check',
        summary: 'archon trigger check',
        args: ['trigger', 'check', '--json'],
        cwd,
      },
      ...this.ownChecks(),
      ...this.sources.map(({ source, cwd: projectCwd }) => ({
        name: 'validate',
        summary: `archon validate workflows --workflow-source ${source}, in ${projectCwd}`,
        args: ['validate', 'workflows', '--workflow-source', source, '--json'],
        cwd: projectCwd,
      })),
    ];
  }

  /** Every check runs, so one report names every failure; any failure keeps the hold. */
  protected async checks(): Promise<void> {
    for (const { name, summary, args, cwd } of this.checkList()) {
      const result = await this.deps.exec(this.deps.archon(...args), cwd);
      this.steps.record(name, result.code === 0 ? 'done' : 'failed', summary, tail(result));
    }
  }

  protected requireChecksPassed(): void {
    const failed = this.report.steps.filter(entry => entry.status === 'failed');
    if (failed.length > 0)
      throw new StepFailure(`checks failed: ${failed.map(entry => entry.name).join(', ')}`);
  }

  /**
   * The withdrawal is the update's last write and its commit point: once the hold is gone the
   * report says so, and a start the withdrawal's drain could not begin is reported after it,
   * with what to run, without calling the update failed before the withdrawal.
   */
  protected async withdraw(updated: string): Promise<Report> {
    const { hold } = this.report;
    const { writes, setId } = this;
    if (!hold.setByThisUpdate || !writes || setId === undefined) {
      const held = hold.before;
      this.steps.record(
        'withdraw',
        'skipped',
        held
          ? `this update did not set the hold of ${held.setBy} at ${held.setAt}; it stays set`
          : 'no hold of this update is set'
      );
      return this.finish(`${updated}.`);
    }
    if (!(await writes.withdrawIfSet(setId))) {
      this.steps.record(
        'withdraw',
        'skipped',
        'the install hold is no longer the one this update set; it stays'
      );
      return this.finish(`${updated}.`);
    }
    hold.withdrawnByThisUpdate = true;
    this.steps.record('withdraw', 'done', 'the hold this update set is withdrawn');
    const failures = await writes.startHeld();
    if (failures.length === 0) {
      this.steps.record('start-held', 'done', 'what the hold kept is started');
      return this.finish(`${updated}.`);
    }
    this.steps.record(
      'start-held',
      'failed',
      'some starts the hold kept did not start',
      failures.join('\n')
    );
    this.report.message = `${updated}, and the hold this update set is withdrawn, but some starts it kept did not start: run what the start-held step names.`;
    return this.report;
  }
}
