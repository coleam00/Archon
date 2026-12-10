/**
 * How `archon update` moves a quick-installer install: the release binary is replaced by the
 * archon asset of a newer release, verified against the release's `checksums.txt`, and the
 * first-party plugins are brought to the new version through the new binary's own
 * `archon provider add` and `archon plugin update`.
 *
 * The download, its verification and a `version` run of the staged file happen before the
 * hold, so a failure there leaves the install, its database and the executable as they were.
 * Nothing runs a byte that did not match `checksums.txt`, and nothing skips that check.
 */
import { access, chmod, constants, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  FIRST_PARTY_PLUGIN_REPO,
  isBinaryReceipt,
  isMaintainedProviderPlugin,
  isProviderReceipt,
} from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { bunTarget, releaseAsset } from '@archon/paths/release-asset';
import { isMaintainedProvider } from '@archon/provider-contract';
import { downloadVerifiedAsset } from '../utils/github-release';
import type { UpdateDeps, UpdateFlags } from './update';
import { errorText, tail, type Check, type Move, type Planned, type Steps } from './update-move';
import type { ReleaseReport } from './update-report';
import { swapExecutable } from './update-swap';

/** The quick-installer install the update moves. */
export interface ReleaseInstall {
  /** The running executable, as a real path: the file the swap replaces. */
  executable: string;
  /** The version the running executable was built as. */
  version: string;
  /** The directory the CLI loaded its environment from; the checks and plugin commands run there. */
  invokedFrom: string;
}

/** The old binary is kept beside the executable: `archon.previous`, `archon.previous.exe`. */
export function previousPath(executable: string): string {
  const ext = extname(executable);
  return join(dirname(executable), `${basename(executable, ext)}.previous${ext}`);
}

/** A path as the platform's shell reads it as one word: PowerShell on Windows, sh elsewhere. */
export function quoted(path: string, platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? `'${path.replaceAll("'", "''")}'`
    : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** A command the plugins step runs on the new binary, and how a person would type it. */
interface PluginCommand {
  args: string[];
  text: string;
}

/**
 * The installed plugins the update brings to the new version: the maintained providers it
 * runs `archon provider add` for, and the other first-party binary plugins (forge, chat) it
 * runs `archon plugin update` for. Third-party plugins and workflow packs are listed, not
 * touched: their compatibility is their author's.
 */
export function pluginsToUpdate({ receipts, broken }: ReceiptScan): {
  providers: string[];
  plugins: string[];
  untouched: string[];
} {
  const firstParty = (id: string) =>
    id.toLowerCase().startsWith(`${FIRST_PARTY_PLUGIN_REPO.toLowerCase()}/`);
  const providers: string[] = [];
  const plugins: string[] = [];
  const untouched: string[] = [];
  for (const receipt of receipts) {
    if (
      isProviderReceipt(receipt) &&
      isMaintainedProvider(receipt.descriptor.id) &&
      isMaintainedProviderPlugin(receipt.id, receipt.descriptor.id)
    )
      providers.push(receipt.descriptor.id);
    else if (isBinaryReceipt(receipt) && firstParty(receipt.id)) plugins.push(receipt.id);
    else untouched.push(receipt.id);
  }
  // A provider receipt of an older protocol reads as broken; `provider add` replaces it.
  for (const entry of broken) {
    const provider = entry.incompatibleProviderReceipt?.descriptor.id;
    if (
      provider !== undefined &&
      isMaintainedProvider(provider) &&
      isMaintainedProviderPlugin(entry.id, provider)
    )
      providers.push(provider);
    else untouched.push(entry.id);
  }
  return { providers, plugins, untouched };
}

export class ReleaseMove implements Move {
  readonly changeStep = 'swap';
  readonly subject: string;
  readonly archon: string;
  private readonly previous: string;
  private readonly staged: string;
  private readonly asset = releaseAsset('archon', bunTarget());
  private installed: ReturnType<typeof pluginsToUpdate> = {
    providers: [],
    plugins: [],
    untouched: [],
  };

  constructor(
    private readonly install: ReleaseInstall,
    private readonly flags: Pick<UpdateFlags, 'ref'>,
    private readonly deps: UpdateDeps,
    private readonly steps: Steps,
    private readonly report: ReleaseReport,
    private readonly platform: NodeJS.Platform = process.platform
  ) {
    const { executable } = install;
    this.subject = `archon at ${executable}`;
    // PowerShell runs a quoted path only through its call operator.
    this.archon =
      platform === 'win32' ? `& ${quoted(executable, platform)}` : quoted(executable, platform);
    this.previous = previousPath(executable);
    this.staged = join(dirname(executable), `.archon-update-${process.pid}${extname(executable)}`);
  }

  private get tag(): string {
    return this.report.targetRef ?? '';
  }

  async inspect(): Promise<void> {
    this.report.from = this.install.version;
    this.installed = pluginsToUpdate(await this.deps.installedPlugins());
  }

  async ready(): Promise<void> {
    const dir = dirname(this.install.executable);
    try {
      await access(dir, constants.W_OK);
    } catch {
      // Never sudo: root's ARCHON_HOME is another install.
      this.steps.fail(
        'preflight',
        `this user cannot write ${dir}, where archon is installed: install archon into a folder you own (the installer's INSTALL_DIR), then run the update from there`
      );
    }
  }

  async resolve(): Promise<void> {
    const { report, steps, install } = this;
    let tag = this.flags.ref;
    if (tag === undefined) {
      try {
        tag = await this.deps.latestRelease();
      } catch (error) {
        return steps.fail('preflight', errorText(error));
      }
    }
    report.targetRef = tag;
    const version = tag.replace(/^v/, '');
    let order: number;
    try {
      order = Bun.semver.order(version, install.version);
    } catch (error) {
      return steps.fail('preflight', `${tag} is not a release tag: ${errorText(error)}`);
    }
    if (order < 0)
      steps.fail(
        'preflight',
        `${tag} is older than this install (v${install.version}); archon update does not go back: use the previous binary, or the installer with VERSION=${tag}`
      );
    report.target = version;
  }

  /** What the plugins step runs on the new binary. */
  private commands(tag: string): PluginCommand[] {
    const { providers, plugins } = this.installed;
    const commands = plugins.map(id => ({
      args: ['plugin', 'update', `${id}@${tag}`],
      text: `${this.archon} plugin update ${id}@${tag}`,
    }));
    if (providers.length > 0)
      commands.unshift({
        args: ['provider', 'add', ...providers],
        text: `${this.archon} provider add ${providers.join(' ')}`,
      });
    return commands;
  }

  describe(): string[] {
    const { report, install, deps, installed } = this;
    const onPath = deps.archonOnPath();
    let path = `archon on PATH runs ${onPath}, not this executable`;
    if (onPath === null) path = 'archon is not on PATH';
    else if (onPath === install.executable) path = 'archon on PATH runs this executable';
    const plugins = [...installed.providers.map(id => `provider ${id}`), ...installed.plugins];
    return [
      report.from === report.target
        ? `already at ${this.tag}`
        : `v${report.from} -> ${this.tag} (${this.asset})`,
      this.flags.ref !== undefined ? 'release named with --ref' : 'latest release',
      plugins.length > 0
        ? `plugins to bring to ${this.tag}: ${plugins.join(', ')}`
        : 'no provider or first-party plugin installed',
      ...(installed.untouched.length > 0
        ? [`plugins left as they are: ${installed.untouched.join(', ')}`]
        : []),
      path,
    ];
  }

  planned(): { prepare: Planned[]; apply: Planned[] } {
    const commands = this.commands(this.tag);
    return {
      prepare: [
        {
          name: 'download',
          summary: `download ${this.asset} of ${this.tag}, verify it against checksums.txt and run its version`,
        },
      ],
      apply: [
        {
          name: 'swap',
          summary: `replace ${this.install.executable}; the old binary stays at ${this.previous}`,
        },
        {
          name: 'plugins',
          summary:
            commands.length > 0
              ? commands.map(command => command.text).join('; ')
              : 'no provider or first-party plugin installed',
        },
      ],
    };
  }

  async prepare(): Promise<void> {
    const { deps, steps, asset, staged, tag } = this;
    let bytes: Uint8Array;
    try {
      bytes = await downloadVerifiedAsset(deps.release(tag), asset);
    } catch (error) {
      return steps.fail('download', `${errorText(error)}; nothing was changed`);
    }
    await writeFile(staged, bytes, { mode: 0o755 });
    // The mode `writeFile` sets is masked by the umask.
    await chmod(staged, 0o755);
    // Verified bytes only. A binary this machine cannot run (no AVX2, say) stops here.
    const probe = await deps.exec([staged, 'version'], dirname(staged));
    if (probe.code !== 0)
      steps.fail(
        'download',
        `the verified ${asset} did not run (version exited ${probe.code}); nothing was changed`,
        tail(probe)
      );
    steps.record('download', 'done', `${asset} of ${tag} matches checksums.txt and runs`);
  }

  async apply(): Promise<Date> {
    const { install, steps, deps, previous, tag } = this;
    try {
      await swapExecutable({
        executable: install.executable,
        staged: this.staged,
        previous,
        platform: this.platform,
      });
    } catch (error) {
      steps.fail(
        'swap',
        `replacing ${install.executable} failed, and it still runs v${install.version}: ${errorText(error)}`
      );
    }
    this.report.previous = previous;
    steps.record(
      'swap',
      'done',
      `${install.executable} is now ${tag}; v${install.version} is kept at ${previous}`
    );
    const commands = this.commands(tag);
    if (commands.length === 0) {
      steps.record('plugins', 'skipped', 'no provider or first-party plugin installed');
      return deps.now();
    }
    const failed: string[] = [];
    const output: string[] = [];
    for (const command of commands) {
      const result = await deps.exec(deps.archon(...command.args), install.invokedFrom);
      if (result.code === 0) continue;
      failed.push(command.text);
      output.push(tail(result));
    }
    if (failed.length > 0) steps.fail('plugins', `run: ${failed.join('; ')}`, output.join('\n'));
    steps.record('plugins', 'done', commands.map(command => command.text).join('; '));
    return deps.now();
  }

  checks(): Check[] {
    return [];
  }

  handSteps(): string[] {
    return this.steps.passed('plugins') ? [] : this.commands(this.tag).map(command => command.text);
  }

  stoppedAfterChange(remaining: string[], holdNote: string): string {
    const { install, previous, platform } = this;
    const moveBack =
      platform === 'win32'
        ? `Move-Item -Force ${quoted(previous, platform)} ${quoted(install.executable, platform)}`
        : `mv ${quoted(previous, platform)} ${quoted(install.executable, platform)}`;
    const back = [moveBack, ...this.commands(`v${install.version}`).map(command => command.text)];
    return ` archon at ${install.executable} is now ${this.tag}, but the update did not finish. Fix the failure, then run: ${remaining.join('; ')}.${holdNote} To go back to v${install.version} instead, stop the archon processes that run it, then run: ${back.join('; ')}.`;
  }

  updated(): string {
    return `Updated to ${this.tag}`;
  }

  async discard(): Promise<void> {
    // After the swap the staged file is the executable; this removes it only when it is left.
    await rm(this.staged, { force: true });
  }
}
