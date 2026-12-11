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
 * output is kept as evidence and never matched. Preflight refreshes the tap with `brew update`
 * before it judges whether the install is current, so a stale tap never reads as current; that
 * changes no installed package and no Archon state, so a failure there leaves nothing to undo.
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
import { PluginSync } from './update-plugins';
import type { Command, HomebrewReport } from './update-report';

/** The formula the release publishes to its tap, by full name, so no other tap's archon answers. */
export const HOMEBREW_FORMULA = 'coleam00/archon/archon';

// Brew refreshes every tap before most commands unless told not to. The update refreshes once,
// explicitly, so the upgrade installs the target it resolved and touches nothing else.
const NO_AUTO_UPDATE = { HOMEBREW_NO_AUTO_UPDATE: '1' };

/** The Homebrew install the update moves. */
export interface HomebrewInstall {
  /** `<prefix>/bin/archon`, the link the upgrade repoints (`stableExecutable`). */
  executable: string;
  /** `<prefix>/bin/brew`, or null when the prefix has none. */
  brew: string | null;
  /** The version the running executable was built as. */
  version: string;
  /** The directory the CLI loaded its environment from; the checks and plugin commands run there. */
  invokedFrom: string;
}

/** The fields of `brew info --json=v2` the update reads; brew may add others. */
const brewInfoSchema = z.object({
  formulae: z
    .array(
      z.object({
        full_name: z.string(),
        pinned: z.boolean(),
        outdated: z.boolean(),
        linked_keg: z.string().nullable(),
        revision: z.number(),
        versions: z.object({ stable: z.string() }),
      })
    )
    .min(1),
});

type BrewFormula = z.infer<typeof brewInfoSchema>['formulae'][number];

/** The keg Homebrew installs for the formula's stable version: `<version>`, or `<version>_<revision>`. */
const stableKeg = ({ versions, revision }: BrewFormula): string =>
  revision > 0 ? `${versions.stable}_${revision}` : versions.stable;

export class HomebrewMove implements Move {
  readonly changeStep = 'brew-upgrade';
  readonly subject: string;
  private readonly plugins: PluginSync;

  constructor(
    private readonly install: HomebrewInstall,
    private readonly flags: Pick<UpdateFlags, 'ref' | 'dryRun'>,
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
    // `min(1)` above: brew answers one formula for the one name it was given.
    return parsed.formulae[0] as BrewFormula;
  }

  async inspect(): Promise<void> {
    const { install, steps, flags } = this;
    this.report.from = install.version;
    if (flags.ref !== undefined)
      steps.fail(
        'preflight',
        `Homebrew installs only its formula's version, so archon update takes no --ref on a Homebrew install; run it without --ref`
      );
    if (install.brew === null)
      steps.fail(
        'preflight',
        `brew is not in the Homebrew prefix this archon was installed under (${homebrewPrefix(install.executable) ?? 'unknown'}); nothing was changed`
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
    await this.plugins.read();
  }

  async resolve(): Promise<void> {
    const { steps, install, flags, report } = this;
    // A dry run reads the tap as last refreshed, as a source dry run reads local refs.
    if (!flags.dryRun) {
      const { argv, cwd } = this.brewCommand('update');
      const result = await this.deps.exec(argv, cwd);
      if (result.code !== 0)
        steps.fail(
          'preflight',
          `brew update exited ${result.code}, so the newest release is unknown; nothing was changed. Fix what brew reports, then:\n\n${this.fixThenUpdate('update')}\n`,
          tail(result)
        );
    }
    const target = (await this.brewInfo('preflight')).versions.stable;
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
    report.target = target;
  }

  async ready(): Promise<void> {
    const wake = await this.deps.wakeJob();
    // An earlier version recorded the versioned file, which the upgrade deletes, so the
    // scheduler could never start the job's watch on the new code.
    if (wake.installed && wake.executable !== this.install.executable)
      this.steps.fail(
        'preflight',
        `the wake job runs ${wake.executable ?? 'a command that does not resolve'}, not ${this.install.executable}, which brew upgrade keeps; the upgrade would remove what it runs. Install it again from this archon with:\n\n${showOperation(
          [
            this.command(['workflow', 'wake', 'schedule', 'remove'], this.install.invokedFrom),
            this.command(['workflow', 'wake', 'schedule', 'install'], this.install.invokedFrom),
          ]
        )}\n\nthen run the update again`
      );
  }

  describe(): string[] {
    const { report, flags } = this;
    return [
      report.from === report.target
        ? `already at ${this.tag}`
        : `v${report.from} -> ${this.tag} through Homebrew (${HOMEBREW_FORMULA})`,
      flags.dryRun
        ? 'read from the tap as last updated; a run refreshes it with brew update first'
        : 'formula data refreshed with brew update',
      ...this.plugins.describe(this.tag),
    ];
  }

  planned(): { prepare: Planned[]; apply: Planned[] } {
    return {
      prepare: [],
      apply: [
        {
          name: 'brew-upgrade',
          summary: `brew upgrade ${HOMEBREW_FORMULA}: v${this.report.from} -> ${this.tag}`,
        },
        this.plugins.planned(this.tag),
      ],
    };
  }

  async prepare(): Promise<void> {
    // Brew downloads inside the upgrade; nothing is staged before the hold.
  }

  async apply(): Promise<Date> {
    const { steps, deps, tag } = this;
    const { argv, cwd } = this.brewCommand('upgrade', HOMEBREW_FORMULA);
    const result = await deps.exec(argv, cwd, NO_AUTO_UPDATE);
    if (result.code !== 0)
      steps.fail(
        'brew-upgrade',
        `brew upgrade ${HOMEBREW_FORMULA} exited ${result.code}`,
        tail(result)
      );
    const info = await this.brewInfo('brew-upgrade');
    if (info.outdated || info.linked_keg !== stableKeg(info))
      steps.fail(
        'brew-upgrade',
        `brew upgrade ${HOMEBREW_FORMULA} exited 0, but Homebrew links ${info.linked_keg ?? 'no keg'} of archon, not ${stableKeg(info)}`,
        tail(result)
      );
    steps.record('brew-upgrade', 'done', `Homebrew links archon ${tag}`);
    await this.plugins.apply(tag);
    return deps.now();
  }

  checks(): Check[] {
    return [];
  }

  handSteps(): Command[] {
    return this.plugins.handSteps(this.tag);
  }

  subjectAfterChange(): string {
    return `Homebrew upgraded archon to ${this.tag}, but the update did not finish.`;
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
