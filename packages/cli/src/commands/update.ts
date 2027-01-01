/**
 * `archon update`: update an install without breaking running work.
 * It holds new starts, waits for live runs to finish on their own, backs up the install,
 * moves the install to its new code, checks the install on that code, waits for the wake job
 * to pass again on it, and withdraws only the hold it set, only when every step passed. How the
 * code moves is the install kind's `Move`: a source checkout fast-forwards and installs its
 * dependencies (`CheckoutMove`); a quick-installer binary is swapped for a verified release
 * and its first-party plugins brought to that release (`ReleaseMove`); a Homebrew install is
 * upgraded by brew and its plugins brought along the same way (`HomebrewMove`). A process
 * cannot replace the image it runs in, so on Docker the same steps (`UpdateSteps`) run in two
 * calls with the image change between them (`ImageUpdate`).
 *
 * Before anything changes it names the upgrading page of every release it crosses
 * (`crossedPages`): in the dry run's report, and in a real run on stderr
 * before the move's preparation and the hold.
 *
 * Preflight and a dry run change nothing the install runs: they read, and on Homebrew refresh
 * brew's formula data with `brew update`. The install is opened for writes (`openForWrites`) only
 * once preflight and the move's preparation passed and this is no dry run. Holds, runs and the
 * wake job are read in-process through the engine's own functions. The checks run the new
 * CLI as subprocesses: their exit code decides the step, their output is evidence only. The
 * update cancels nothing and deletes nothing an operator owns; it writes the hold, the backup
 * directory and the move's own change. Its report is printed, never stored; the command line
 * reaches it through `update-entry.ts`.
 */
import type { BackupHomeResult } from '@archon/core/operations/home-backup';
import type { BackupRefusal } from '@archon/core/operations/home-backup-refusal';
import type { OperationOutcome } from '@archon/core/operations/operation';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import type { Release } from '@archon/core/plugins/github-release';
import {
  WAKE_SCHEDULE_STATUS_ARGS,
  wakeScheduleInstallArgs,
} from '@archon/workflows/wake-schedule-commands';
import {
  describeWakeJobHealth,
  wakeJobPassesOn,
  wakeJobRepair,
  type WakeJob,
} from './wake-schedule';
import { CheckoutMove } from './update-checkout';
import { HOMEBREW_FORMULA, HomebrewMove, type HomebrewInstall } from './update-homebrew';
import {
  errorText,
  showOperation,
  StepFailure,
  type Steps,
  tail,
  type Check,
  type Move,
} from './update-move';
import { updateImage, type ImageInstall } from './update-image';
import { baseReport, UpdateSteps } from './update-steps';
import { crossedPages, type ReleaseLookup } from './update-pages';
import { ReleaseMove } from './update-release';
import {
  upgradingLines,
  type Command,
  type HomebrewReport,
  type InstallHold,
  type ReleaseReport,
  type Restart,
  type SourceReport,
  type UpdateReport,
} from './update-report';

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

export interface UpdateFlags {
  dryRun: boolean;
  /**
   * The target: a commit the checkout knows (source; default: the upstream of its branch),
   * or a release tag (quick-installer; default: the latest release). Homebrew refuses it.
   */
  ref?: string;
  backupDir: string;
  waitMinutes: number;
  pollSeconds: number;
  restartSeconds: number;
  /** PostgreSQL only: the operator took a backup the update cannot take. */
  databaseBackedUp: boolean;
  workflowSources: string[];
  /**
   * The flags above that the command line named, as it takes them: what a printed "run it again"
   * repeats. Not `ref`, which only an install kind that never prints it takes.
   */
  given: string[];
}

/** The writes the update makes on the install, open only after preflight passed. */
export interface InstallWrites {
  /** Hold the install; a hold already set is kept as it is (`alreadySet`). */
  setHold(): Promise<
    | { hold: InstallHold; alreadySet: true }
    | { hold: InstallHold; alreadySet: false; setId: string }
  >;
  /** Withdraw the install hold only while it is the set `setHold` named `setId`; true when withdrawn. */
  withdrawIfSet(setId: string): Promise<boolean>;
  /**
   * What the withdrawal's drain of the starts the hold kept left: what to run for each drain
   * that failed. `withdrawIfSet` runs that drain; this starts nothing itself.
   */
  startHeld(): Promise<string[]>;
}

/**
 * Everything the update reads and writes outside the checkout's git and the subprocesses.
 * The reads go through the store opened read-only; `openForWrites` reopens it for writes.
 * There is no operation that cancels, abandons or deletes a run.
 */
export interface UpdateDeps extends ReleaseLookup {
  /** Run a command, with `env` added to this process's; never throws for a nonzero exit. */
  exec(argv: string[], cwd: string, env?: Record<string, string>): Promise<CommandResult>;
  /**
   * The Archon CLI being updated, so checks run the code just installed: the checkout's
   * `cli.ts`, or whatever binary is at the executable path now.
   */
  archon: (...args: string[]) => string[];
  store: Store;
  /** The install hold set now, or null. */
  currentHold(): Promise<InstallHold | null>;
  runs(): Promise<LiveRuns>;
  wakeJob(): Promise<WakeJob>;
  /** The installation `archon` runs (`installationOf`), which the wake job must run too. */
  installation(): string | undefined;
  /**
   * The revision installed now (`engineFingerprint`): the checkout's commit, or the file
   * identity of the binary `archon` runs, read through its link. The wake job's watch records
   * the one it loaded in each pass.
   */
  revision(): string | undefined;
  /** `archon serve`, when this home records one that runs. */
  services(): Promise<Restart[]>;
  /** The pack sources the install's trigger files name. */
  discoverSources(): Promise<WorkflowSource[]>;
  openForWrites(): Promise<InstallWrites>;
  /**
   * Back up the install into a new directory under `dir`, through the backup operation: the
   * checked database copy and the operator-owned files of the home.
   */
  backupHome(dir: string): Promise<OperationOutcome<BackupHomeResult, BackupRefusal>>;
  /** Quick-installer: the files of one Archon release. */
  release(tag: string): Release;
  /** A release binary (quick installer or Homebrew): the installed plugins, whose versions follow the binary's. */
  installedPlugins(): Promise<ReceiptScan>;
  /** Where `archon` on PATH resolves, or null when it is not on PATH. */
  archonOnPath(): string | null;
  /** Tell the operator something while the update runs; stdout stays the one report. */
  announce(text: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): Date;
}

/**
 * How the update reaches the install. `invokedFrom` is the directory the CLI loaded
 * its environment from; the checks run there, so they read the same install. A source
 * install must be invoked from its checkout.
 */
export type UpdateEntry =
  | {
      installKind: 'source';
      checkout: string;
      invokedFrom: string;
      connect(): Promise<UpdateDeps>;
    }
  | {
      installKind: 'quick-installer';
      executable: string;
      version: string;
      invokedFrom: string;
      connect(): Promise<UpdateDeps>;
    }
  | (HomebrewInstall & { installKind: 'homebrew'; connect(): Promise<UpdateDeps> })
  | (ImageInstall & { installKind: 'docker'; connect(): Promise<UpdateDeps> });

/**
 * One update: the sequence of every kind that changes its own code, with the kind's `Move` doing so.
 */
class Update extends UpdateSteps<UpdateReport> {
  private wake: WakeJob = { installed: false };
  /** The installed revision as the move began, once it began; undefined before. */
  private beforeMove: { revision: string | undefined } | undefined;

  private readonly move: Move;

  constructor(
    flags: UpdateFlags,
    cwd: string,
    deps: UpdateDeps,
    report: UpdateReport,
    move: (deps: UpdateDeps, steps: Steps) => Move
  ) {
    super(flags, cwd, deps, report);
    this.move = move(deps, this.steps);
  }

  protected override ownChecks(): Check[] {
    return this.move.checks();
  }

  async run(): Promise<UpdateReport> {
    try {
      if (await this.preflight()) return await this.atTarget();
      if (this.flags.dryRun) {
        this.plan();
        return this.finish('Dry run: nothing was changed.');
      }
      const pages = upgradingLines(this.report.upgrading);
      if (pages.length > 0) await this.deps.announce(pages.join('\n'));
      await this.move.prepare();
      await this.hold();
      await this.waitForQuiet();
      await this.backup();
      // A paused run can be answered and resume while the update waits; check once more right
      // before the code changes.
      if ((await this.deps.runs()).live.length > 0) await this.waitForQuiet();
      this.beforeMove = { revision: this.deps.revision() };
      const changedAt = await this.move.apply();
      await this.checks();
      const restartFrom = await this.wakeDefinition(changedAt);
      if (restartFrom) await this.wakeRestart(restartFrom);
      else this.steps.record('wake-restart', 'skipped', 'the wake job definition was not upgraded');
      this.requireChecksPassed();
      return await this.withdraw(this.move.updated());
    } catch (error) {
      return this.stopped(error);
    } finally {
      await this.move.discard();
    }
  }

  private stopped(error: unknown): UpdateReport {
    // An engine read that throws ends the update like a failed step, so the report, and what
    // it says about the hold, is always printed.
    if (!(error instanceof StepFailure))
      this.steps.record('unexpected', 'failed', errorText(error));
    const { hold, steps } = this.report;
    const mine = hold.setByThisUpdate !== null && !hold.withdrawnByThisUpdate;
    const kept = hold.before ? ` The hold set by ${hold.before.setBy} stays set.` : '';
    // Every command below runs where the update ran: the CLI reads its project's settings,
    // `DATABASE_URL` included, from there, so a `hold withdraw` pasted elsewhere could withdraw another hold.
    // It is printed only when this update set the hold, so it names that set and removes nothing else.
    const setId = this.setId === undefined ? [] : ['--set-id', this.setId];
    const withdraw = this.move.command(['hold', 'withdraw', '--install', ...setId], this.cwd);
    let next = kept;
    if (this.codeChanged()) next = this.afterChange(mine, kept, withdraw);
    else if (mine)
      next = ` ${this.move.subject} was not changed, and the hold this update set is still set. Fix the failure, then withdraw the hold and run the update again:\n\n${showOperation([withdraw, this.move.command(['update'], this.cwd)])}`;
    const reason = error instanceof StepFailure ? error.message : steps.at(-1)?.summary;
    this.report.message = `Update stopped: ${reason}.${next}`.trimEnd();
    return this.report;
  }

  /**
   * An install already at the target. Unheld, or of a move that is at the target only once it
   * passed (`Move.unfinishedAtTarget`; preflight reads no hold then), it is done. Held on
   * Homebrew, an earlier update may have stopped after brew relinked and then failed, and its
   * recovery may not have run: the update cannot tell, so it reports the hold and prints that recovery, the move's
   * own steps at the target, every check and the wake job's status, before the withdrawal. It
   * changes nothing and leaves the hold as it is.
   */
  private async atTarget(): Promise<UpdateReport> {
    const { report, move, cwd } = this;
    const held = report.hold.before;
    if (!held) return this.finish(`Already at ${report.targetRef}; nothing to update.`);
    this.wake = await this.deps.wakeJob();
    this.sources = await this.readSources();
    const retry = this.remaining();
    report.recovery = { retry, back: null };
    report.message = [
      `Already at ${report.targetRef}, but the install is held (set by ${held.setBy} at ${held.setAt}). An earlier update may have stopped before it finished; nothing was changed and the hold stays. To finish it, run:\n\n${showOperation(retry)}\n\n`,
      `Once each passes${this.wake.installed ? ", and the wake job's status in it says the job's own watch passed a wake on this archon" : ''}, withdraw the hold if it was set for the update:\n\n${showOperation([move.command(['hold', 'withdraw', '--install'], cwd)])}`,
    ].join('');
    return report;
  }

  /**
   * Whether the stop left the install on other code than it ran: the installed revision moved
   * since the move began. A move can fail after it changed the code (brew relinks, then exits
   * nonzero), so the steps that passed do not say it. A revision that cannot be read is taken
   * as changed, so the recovery still finishes everything before the hold is withdrawn.
   */
  private codeChanged(): boolean {
    const before = this.beforeMove;
    if (before === undefined) return false;
    return before.revision === undefined || this.deps.revision() !== before.revision;
  }

  /**
   * The stop message once the code changed: finish the update by hand before anything reopens
   * starts. It shows exactly the operations the report carries (`recovery`), one block each,
   * then the withdrawal, when this update set the hold, and the way back, when the move keeps one.
   */
  private afterChange(mine: boolean, kept: string, withdraw: Command): string {
    const { move } = this;
    const retry = this.remaining();
    const back = move.back();
    this.report.recovery = { retry, back: back?.steps ?? null };
    const wakeNote =
      this.wake.installed && !this.steps.passed('wake-restart')
        ? " and the wake job's status in it says the job's own watch passed a wake on this archon"
        : '';
    return [
      ` ${move.subjectAfterChange()}`,
      retry.length > 0 ? ` Fix the failure, then run:\n\n${showOperation(retry)}\n\n` : ' ',
      mine
        ? `Once each passes${wakeNote}, withdraw the hold this update set:\n\n${showOperation([withdraw])}`
        : kept.trimStart(),
      back
        ? `\n\nTo go back to ${back.to} instead, stop the archon processes that run it, then run:\n\n${showOperation(back.steps)}`
        : '',
    ].join('');
  }

  /**
   * Reads only: a refusal here leaves the install as it was. An install already at the
   * target is reported as such before anything a move needs is asked for, such as a
   * PostgreSQL backup. Returns true when the install is already there.
   */
  private async preflight(): Promise<boolean> {
    const { report, deps, move } = this;
    await move.inspect();
    await move.resolve();
    // Before every later refusal, so one that hands over the installer command names them too.
    report.upgrading = await crossedPages(() => move.versions(), deps.upgradingPages);
    if (report.from === report.target) {
      this.steps.record('preflight', 'done', move.describe().join('; '));
      if (move.unfinishedAtTarget) report.hold.before = await deps.currentHold();
      return true;
    }
    this.requireDatabaseBackup();
    this.wake = await deps.wakeJob();
    // A job the scheduler cannot run would never restart on the new code: refuse it here,
    // with the repair `wake schedule status` gives, rather than hold and wait it out.
    const unhealthy =
      this.wake.installed &&
      describeWakeJobHealth(
        this.wake,
        steps => `\n\n${showOperation(steps.map(args => move.command(args, this.cwd)))}\n\n`
      );
    if (unhealthy) this.steps.fail('preflight', `${unhealthy}then run the update again`);
    // The job belongs to the home, so another copy of archon sharing it can own it; its
    // restart would not run the code this update installs.
    if (this.wake.installed && this.wake.installation !== deps.installation())
      this.steps.fail(
        'preflight',
        `the wake job of this home runs ${this.wake.installation ?? `a command that does not resolve (${this.wake.path})`}, not the archon this update replaces (${deps.installation() ?? 'unknown'}), so its restart would not run the new code: install it from this archon with:\n\n${showOperation(wakeJobRepair(this.wake).map(args => move.command(args, this.cwd)))}\n\nthen run the update again`
      );
    this.sources = await this.readSources();
    await move.ready();
    report.hold.before = await deps.currentHold();
    const runs = await deps.runs();
    report.restart = [...(await deps.services()), { kind: 'hand-started' }];
    this.steps.record('preflight', 'done', this.describeInstall(runs).join('; '));
    return false;
  }

  private describeInstall(runs: LiveRuns): string[] {
    return [
      ...this.move.describe(),
      ...this.describeEngine(runs),
      this.wake.installed ? 'wake job installed' : 'no wake job',
    ];
  }

  private plan(): void {
    const { wake, steps } = this;
    const moves = this.move.planned();
    for (const { name, summary } of moves.prepare) steps.record(name, 'planned', summary);
    this.planHoldToBackup();
    for (const { name, summary } of moves.apply) steps.record(name, 'planned', summary);
    this.planChecks();
    if (this.wakeDefinitionArgs())
      steps.record(
        'wake-definition',
        'planned',
        'upgrade the wake job definition an earlier version installed, on the new code, so its own watch records its passes'
      );
    steps.record(
      'wake-restart',
      'planned',
      wake.installed
        ? "wait for the wake job's own watch to pass a wake on the new code (its watch exits when the code changes)"
        : 'no wake job to restart'
    );
    this.planWithdraw();
  }

  /**
   * What is left to run by hand when the update stopped after the code changed: the move's
   * own steps, each check that did not pass, and the wake job's pass. Withdrawing the hold before
   * these pass would reopen starts on code nobody checked.
   */
  private remaining(): Command[] {
    const { steps, move, cwd } = this;
    const upgrade = this.wakeDefinitionArgs();
    return [
      ...move.handSteps(),
      // The argv and directory each check ran with, so the retry is that check, wherever it
      // is pasted.
      ...this.checkList()
        .filter(check => !steps.passed(check.name, check.summary))
        .map(check => move.command(check.args, check.cwd)),
      ...(upgrade && !steps.passed('wake-definition') ? [move.command(upgrade, cwd)] : []),
      ...(this.wake.installed && !steps.passed('wake-restart')
        ? [move.command([...WAKE_SCHEDULE_STATUS_ARGS], cwd)]
        : []),
    ];
  }

  /**
   * The new code's `wake schedule install`, when the installed definition has no launch key:
   * an earlier version installed it, its watch can never write the job's record, and only the
   * new code knows how to add the key. Its own interval, so the schedule does not change, or
   * none when it is unreadable, so the new code's default applies.
   */
  private wakeDefinitionArgs(): string[] | undefined {
    const { wake } = this;
    if (!wake.installed || wake.key !== undefined) return undefined;
    return wakeScheduleInstallArgs(wake.intervalSeconds);
  }

  /**
   * Upgrades a definition without a launch key (`wakeDefinitionArgs`). Returns when the wake
   * restart's wait starts: `changedAt`, or the time the upgrade finished; `undefined` when it
   * failed.
   */
  private async wakeDefinition(changedAt: Date): Promise<Date | undefined> {
    const args = this.wakeDefinitionArgs();
    if (!args) return changedAt;
    const result = await this.deps.exec(this.deps.archon(...args), this.cwd);
    const ok = result.code === 0;
    this.steps.record(
      'wake-definition',
      ok ? 'done' : 'failed',
      ok
        ? 'the wake job definition carries its launch key'
        : 'the wake job definition was not upgraded',
      tail(result)
    );
    return ok ? this.deps.now() : undefined;
  }

  /**
   * The wake job's watch exits when the engine it loaded changes (`engineFingerprint`: the
   * checkout's commit, or the binary's file identity), and its scheduler starts it again on
   * the new code. A successful wake pass of the job's own watch on this installation at the
   * new revision (`wakeJobPassesOn`) proves it; a failed pass keeps the update waiting.
   * `changedAt` starts the wait: when the code moved, or when its definition was upgraded.
   */
  private async wakeRestart(changedAt: Date): Promise<void> {
    const { deps, flags } = this;
    if (!this.wake.installed) return;
    const deadline = changedAt.getTime() + flags.restartSeconds * 1000;
    let seen = 'no wake pass from a restarted wake watch';
    for (;;) {
      const job = await deps.wakeJob();
      // A completed wake pass, not just any record: retention can record before the first one.
      const pass = wakeJobPassesOn(job, deps.installation(), deps.revision());
      if (pass) {
        if (pass.ok) {
          this.steps.record('wake-restart', 'done', `the wake job passes again as pid ${pass.pid}`);
          return;
        }
        seen = `the restarted wake watch (pid ${pass.pid}) failed its wake pass at ${pass.at}`;
      }
      if (deps.now().getTime() >= deadline) {
        this.steps.record(
          'wake-restart',
          'failed',
          `${seen} within ${flags.restartSeconds}s; check:\n\n${showOperation([this.move.command([...WAKE_SCHEDULE_STATUS_ARGS], this.cwd)])}`
        );
        return;
      }
      await deps.sleep(5000);
    }
  }
}

/** The report an update starts from, and the move its install kind makes. */
function startUpdate(
  flags: UpdateFlags,
  entry: Exclude<UpdateEntry, { installKind: 'docker' }>
): { report: UpdateReport; move(deps: UpdateDeps, steps: Steps): Move } {
  if (entry.installKind === 'source') {
    const report: SourceReport = {
      ...baseReport(flags),
      installKind: 'source',
      checkout: entry.checkout,
    };
    return {
      report,
      move: (deps, steps) => new CheckoutMove(entry.checkout, flags, deps, steps, report),
    };
  }
  if (entry.installKind === 'homebrew') {
    const report: HomebrewReport = {
      ...baseReport(flags),
      installKind: 'homebrew',
      executable: entry.executable,
      formula: HOMEBREW_FORMULA,
    };
    return {
      report,
      move: (deps, steps) => new HomebrewMove(entry, flags, deps, steps, report),
    };
  }
  const report: ReleaseReport = {
    ...baseReport(flags),
    installKind: 'quick-installer',
    executable: entry.executable,
    previous: null,
  };
  return { report, move: (deps, steps) => new ReleaseMove(entry, flags, deps, steps, report) };
}

export async function updateInstall(flags: UpdateFlags, entry: UpdateEntry): Promise<UpdateReport> {
  if (entry.installKind === 'docker') return updateImage(flags, entry);
  const { report, move } = startUpdate(flags, entry);
  const refused = (summary: string): UpdateReport => {
    // Nothing was changed: the install was not opened, or opened only to read.
    report.steps.push({ name: 'preflight', status: 'failed', summary });
    report.message = `Update stopped: ${summary}.`;
    return report;
  };
  if (entry.installKind === 'source' && entry.invokedFrom !== entry.checkout)
    return refused(
      `run archon update from the checkout it updates (cd ${entry.checkout}): Archon read its settings from ${entry.invokedFrom}, where a project .archon/.env can name another database`
    );
  let deps: UpdateDeps;
  try {
    deps = await entry.connect();
  } catch (error) {
    return refused(errorText(error));
  }
  return new Update(flags, entry.invokedFrom, deps, report, move).run();
}
