/**
 * How `archon update` moves a Homebrew install: `brew upgrade` of the archon formula, then the
 * first-party plugins brought to the new version through the new binary's own
 * `archon provider add` and `archon plugin update` (`PluginSync`, as on the quick installer).
 *
 * Homebrew owns the installed files: archon never writes into its prefix, and only brew moves
 * them. Every archon command the update runs goes through `<prefix>/bin/archon`, the link the
 * upgrade repoints, so after it every check and plugin command runs the new binary. Brew is
 * the one in the prefix this keg sits under, not one found on PATH.
 *
 * Brew's outcome is read from its exit status and its `info --json=v2` document only; its
 * output is kept as evidence and never matched. Whether the install is current is brew's own
 * answer: the keg it links against the keg of the formula's stable version, so a formula
 * revision at the same release is an upgrade too. Preflight, a dry run included, refreshes
 * the tap with `brew update` before it reads that, so a stale tap never reads as current;
 * `brew update` changes no installed package and no Archon state, so a failure there leaves
 * nothing to undo.
 */
import { z } from '@hono/zod-openapi';
import { homebrewPrefix } from '@archon/paths/install-kind';
import type { UpdateDeps, UpdateFlags } from './update';
import {
  errorText,
  showOperation,
  tail,
  type Check,
  type Move,
  type Planned,
  type Steps,
} from './update-move';
import type { VersionRange } from './update-pages';
import { PluginSync } from './update-plugins';
import { wakeJobRepair } from './wake-schedule';
import type { Command, HomebrewReport } from './update-report';

/** The formula the release publishes to its tap, by full name, so no other tap's archon answers. */
export const HOMEBREW_FORMULA = 'coleam00/archon/archon';

// Brew refreshes every tap before most commands unless told not to. The update refreshes once,
// explicitly, so the upgrade installs the target it resolved.
const NO_AUTO_UPDATE = { HOMEBREW_NO_AUTO_UPDATE: '1' };

/** The Homebrew install the update moves. */
export interface HomebrewInstall {
  /** `<prefix>/bin/archon`, the link the upgrade repoints (`stableExecutable`). */
  executable: string;
  /** `<prefix>/bin/brew`, or null when the prefix has none. */
  brew: string | null;
  /** The version the running executable was built as; the target may not be older. */
  version: string;
  /** The directory the CLI loaded its environment from; the checks and plugin commands run there. */
  invokedFrom: string;
}

/** The fields of `brew info --json=v2` the update reads; brew may add others. */
const brewInfoSchema = z.object({
  formulae: z
    .array(
      z.object({
        pinned: z.boolean(),
        linked_keg: z.string().nullable(),
        revision: z.number(),
        versions: z.object({ stable: z.string() }),
      })
    )
    .nonempty(),
});

type BrewFormula = z.infer<typeof brewInfoSchema>['formulae'][number];

/** The keg Homebrew installs for the formula's stable version: `<version>`, or `<version>_<revision>`. */
const stableKeg = ({ versions, revision }: BrewFormula): string =>
  revision > 0 ? `${versions.stable}_${revision}` : versions.stable;

export class HomebrewMove implements Move {
  readonly unfinishedAtTarget = true;
  readonly subject: string;
  private readonly plugins: PluginSync;
  /** The formula's stable version, once resolved; the keg name can add a formula revision. */
  private stable: string | undefined;

  constructor(
    private readonly install: HomebrewInstall,
    private readonly flags: Pick<UpdateFlags, 'ref'>,
    private readonly deps: UpdateDeps,
    private readonly steps: Steps,
    private readonly report: HomebrewReport
  ) {
    this.subject = `Homebrew's archon at ${install.executable}`;
    this.plugins = new PluginSync(deps, steps, install.invokedFrom);
  }

  command(args: string[], cwd: string): Command {
    return { argv: this.deps.archon(...args), cwd };
  }

  private get tag(): string {
    return this.report.targetRef ?? '';
  }

  /** Brew as the update runs it and shows it; `inspect` refuses an install without one first. */
  private brewCommand(...args: string[]): Command {
    const { brew, invokedFrom } = this.install;
    if (brew === null) throw new Error('brew is not in the Homebrew prefix');
    return { argv: [brew, ...args], cwd: invokedFrom };
  }

  /**
   * The upgrade, as the update runs it and as a recovery shows it: only the archon formula,
   * without the auto-update, and without brew's default upgrade or reinstall of the installed
   * formulas that depend on it.
   */
  private upgradeCommand(): Command {
    const { argv, cwd } = this.brewCommand('upgrade', HOMEBREW_FORMULA);
    return {
      argv: [
        'env',
        'HOMEBREW_NO_AUTO_UPDATE=1',
        'HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK=1',
        ...argv,
      ],
      cwd,
    };
  }

  /** A brew command to fix what stopped the update, then the update again, as one operation. */
  private fixThenUpdate(...brewArgs: string[]): string {
    return showOperation([
      this.brewCommand(...brewArgs),
      this.command(['update'], this.install.invokedFrom),
    ]);
  }

  /** The formula as brew reads it now, or the step fails with brew's output. */
  private async brewInfo(step: string): Promise<BrewFormula> {
    const { argv, cwd } = this.brewCommand('info', '--json=v2', HOMEBREW_FORMULA);
    const result = await this.deps.exec(argv, cwd, NO_AUTO_UPDATE);
    if (result.code !== 0)
      return this.steps.fail(
        step,
        `brew info ${HOMEBREW_FORMULA} exited ${result.code}`,
        tail(result)
      );
    let parsed: z.infer<typeof brewInfoSchema>;
    try {
      parsed = brewInfoSchema.parse(JSON.parse(result.stdout));
    } catch (error) {
      return this.steps.fail(
        step,
        `brew info --json=v2 ${HOMEBREW_FORMULA} did not describe the formula: ${errorText(error)}`,
        tail(result)
      );
    }
    // Brew answers one formula for the one name it was given.
    return parsed.formulae[0];
  }

  async inspect(): Promise<void> {
    const { install, steps, flags } = this;
    if (flags.ref !== undefined)
      steps.fail(
        'preflight',
        `Homebrew installs only its formula's version, so archon update takes no --ref on a Homebrew install; run it without --ref`
      );
    if (install.brew === null)
      steps.fail(
        'preflight',
        `brew is not in the Homebrew prefix ${install.executable} was installed under; nothing was changed`
      );
    // `stableExecutable` found no `<prefix>/bin/archon` leading to the running keg.
    if (homebrewPrefix(install.executable) !== undefined)
      steps.fail(
        'preflight',
        `Homebrew does not link the running archon (${install.executable}), so the upgrade would not reach it; nothing was changed. Link it, then update:\n\n${this.fixThenUpdate('link', HOMEBREW_FORMULA)}\n`
      );
    const info = await this.brewInfo('preflight');
    if (info.pinned)
      steps.fail(
        'preflight',
        `${HOMEBREW_FORMULA} is pinned, so brew will not upgrade it; nothing was changed. Unpin it, then update:\n\n${this.fixThenUpdate('unpin', HOMEBREW_FORMULA)}\n`
      );
    // The link leads to the running keg (checked above), so the keg brew links is this one.
    if (info.linked_keg === null)
      return steps.fail(
        'preflight',
        `brew reports no linked keg of ${HOMEBREW_FORMULA}, though ${install.executable} leads to the running archon; nothing was changed`
      );
    this.report.from = info.linked_keg;
    await this.plugins.read();
  }

  async resolve(): Promise<void> {
    const { steps, install, report } = this;
    // A dry run refreshes too: its target is the one a run would choose.
    const { argv, cwd } = this.brewCommand('update');
    const refreshed = await this.deps.exec(argv, cwd);
    if (refreshed.code !== 0)
      steps.fail(
        'preflight',
        `brew update exited ${refreshed.code}, so the newest release is unknown; nothing was changed. Fix what brew reports, then:\n\n${this.fixThenUpdate('update')}\n`,
        tail(refreshed)
      );
    const info = await this.brewInfo('preflight');
    const target = info.versions.stable;
    report.targetRef = `v${target}`;
    let order: number;
    try {
      order = Bun.semver.order(target, install.version);
    } catch (error) {
      return steps.fail(
        'preflight',
        `${HOMEBREW_FORMULA} offers ${target}, which is not a release version: ${errorText(error)}`
      );
    }
    if (order < 0)
      steps.fail(
        'preflight',
        `${HOMEBREW_FORMULA} offers v${target}, older than this install (v${install.version}); archon update does not go back`
      );
    report.target = stableKeg(info);
    this.stable = target;
  }

  async versions(): Promise<VersionRange> {
    if (this.stable === undefined) throw new Error('versions before the target resolved');
    return { from: this.install.version, to: this.stable };
  }

  async ready(): Promise<void> {
    const wake = await this.deps.wakeJob();
    // An earlier version recorded the versioned file, which the upgrade deletes, so the
    // scheduler could never start the job's watch on the new code.
    if (wake.installed && wake.executable !== this.install.executable)
      this.steps.fail(
        'preflight',
        `the wake job runs ${wake.executable ?? 'a command that does not resolve'}, not ${this.install.executable}, which brew upgrade keeps; the upgrade would remove what it runs. Install it again from this archon with:\n\n${showOperation(
          wakeJobRepair(wake).map(args => this.command(args, this.install.invokedFrom))
        )}\n\nthen run the update again`
      );
  }

  describe(): string[] {
    const { report } = this;
    return [
      report.from === report.target
        ? `already at ${this.tag}`
        : `${report.from} -> ${report.target} through Homebrew (${HOMEBREW_FORMULA})`,
      'formula data refreshed with brew update',
      ...this.plugins.describe(this.tag),
    ];
  }

  planned(): { prepare: Planned[]; apply: Planned[] } {
    return {
      prepare: [],
      apply: [
        {
          name: 'brew-upgrade',
          summary: `${showOperation([this.upgradeCommand()])}: ${this.report.from} -> ${this.report.target}`,
        },
        this.plugins.planned(this.tag),
      ],
    };
  }

  async prepare(): Promise<void> {
    // Brew downloads inside the upgrade; nothing is staged before the hold.
  }

  async apply(): Promise<Date> {
    const { steps, deps, tag, report } = this;
    const { argv, cwd } = this.upgradeCommand();
    const result = await deps.exec(argv, cwd);
    if (result.code !== 0)
      steps.fail(
        'brew-upgrade',
        `brew upgrade ${HOMEBREW_FORMULA} exited ${result.code}`,
        tail(result)
      );
    const { linked_keg } = await this.brewInfo('brew-upgrade');
    if (linked_keg !== report.target)
      steps.fail(
        'brew-upgrade',
        `brew upgrade ${HOMEBREW_FORMULA} exited 0, but Homebrew links ${linked_keg ?? 'no keg'} of archon, not ${report.target}`,
        tail(result)
      );
    steps.record('brew-upgrade', 'done', `Homebrew links archon ${tag}`);
    await this.plugins.apply(tag);
    return deps.now();
  }

  checks(): Check[] {
    return [];
  }

  /**
   * The upgrade again when it did not pass (brew can relink, then fail; once current it does
   * nothing), then the plugins at the target.
   */
  handSteps(): Command[] {
    return [
      ...(this.steps.passed('brew-upgrade') ? [] : [this.upgradeCommand()]),
      ...this.plugins.handSteps(this.tag),
    ];
  }

  subjectAfterChange(): string {
    return `Homebrew moved ${this.install.executable} off archon ${this.report.from}, but the update did not finish.`;
  }

  /** Homebrew keeps no earlier keg to return to once it cleaned up. */
  back(): null {
    return null;
  }

  updated(): string {
    return `Updated to ${this.tag} through Homebrew`;
  }

  async discard(): Promise<void> {
    // Nothing was staged.
  }
}
