/**
 * How `archon update` moves a quick-installer install: the release binary is replaced by the
 * archon asset of a newer release, verified against the release's `checksums.txt`, and the
 * first-party plugins are brought to the new version through the new binary's own
 * `archon provider add` and `archon plugin update`.
 *
 * The download, its verification and a `version` run of the staged file happen before the
 * hold, so a failure there leaves the install, its database and the executable as they were.
 * The `version` run gets a scratch `ARCHON_HOME`: a compiled archon records its executable
 * in its home's `install.json` as it starts, and the live one must not name a file that may
 * never be swapped in. Nothing runs a byte that did not match `checksums.txt`, and nothing
 * skips that check.
 */
import { access, chmod, constants, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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
import {
  errorText,
  powershellString,
  showOperation,
  tail,
  type Check,
  type Move,
  type Planned,
  type Steps,
} from './update-move';
import type { Command, ReleaseReport } from './update-report';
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
    private readonly report: ReleaseReport
  ) {
    const { executable } = install;
    this.subject = `archon at ${executable}`;
    this.previous = previousPath(executable);
    this.staged = join(dirname(executable), `.archon-update-${process.pid}${extname(executable)}`);
  }

  command(args: string[], cwd: string): Command {
    return { argv: this.deps.archon(...args), cwd };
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
      // archon update never elevates: root's ARCHON_HOME is another install, so only the
      // installer, which elevates just the file move, can update this one.
      this.steps.fail(
        'preflight',
        `this user cannot write ${dir}, where archon is installed, and archon update does not elevate. Update it with the installer at ${this.tag}, which asks for sudo itself:\n\n${showOperation(this.installerUpdate())}\n`
      );
    }
  }

  /**
   * The installer at the target release, into this executable's directory, with the providers
   * this install has, then the first-party plugin updates the installer does not make. The
   * installer reads `VERSION`, `INSTALL_DIR`, `SKIP_CHECKSUM` and the provider selection
   * (comma-separated; `ARCHON_PROVIDERS`, or `-Providers` on Windows).
   */
  private installerUpdate(): Command[] {
    const dir = dirname(this.install.executable);
    const cwd = this.install.invokedFrom;
    const providers = this.installed.providers.join(',');
    // Set explicitly, an empty selection included: the inherited environment must never skip
    // the installer's checksum check or choose providers this install does not have.
    const installer: Command =
      process.platform === 'win32'
        ? {
            argv: [
              'powershell',
              '-NoProfile',
              '-Command',
              [
                `$env:VERSION = ${powershellString(this.tag)}`,
                `$env:INSTALL_DIR = ${powershellString(dir)}`,
                "$env:SKIP_CHECKSUM = 'false'",
                // PowerShell removes a variable set to '', so the selection, empty included,
                // goes as the installer's own -Providers parameter.
                `& ([scriptblock]::Create((irm https://archon.diy/install.ps1))) -Providers ${powershellString(providers)}`,
              ].join('; '),
            ],
            cwd,
          }
        : {
            argv: [
              'env',
              `VERSION=${this.tag}`,
              `INSTALL_DIR=${dir}`,
              'SKIP_CHECKSUM=false',
              `ARCHON_PROVIDERS=${providers}`,
              // pipefail: a download that fails fails the step, not just the shell after it.
              'bash',
              '-o',
              'pipefail',
              '-c',
              'curl -fsSL https://archon.diy/install | bash',
            ],
            cwd,
          };
    return [installer, ...this.pluginUpdates(this.tag)];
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

  /** The first-party plugin updates to `tag`, as the plugins step runs them. */
  private pluginUpdates(tag: string): Command[] {
    const cwd = this.install.invokedFrom;
    return this.installed.plugins.map(id => ({
      argv: this.deps.archon('plugin', 'update', `${id}@${tag}`),
      cwd,
    }));
  }

  /**
   * What the plugins step runs on the executable to bring the plugins to `tag`: the providers,
   * then the other first-party plugins. One list serves the step, its retry and the way back.
   */
  private pluginCommands(tag: string): Command[] {
    const { providers } = this.installed;
    return [
      ...(providers.length > 0
        ? [
            {
              argv: this.deps.archon('provider', 'add', ...providers),
              cwd: this.install.invokedFrom,
            },
          ]
        : []),
      ...this.pluginUpdates(tag),
    ];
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
    const commands = this.pluginCommands(this.tag);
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
              ? showOperation(commands)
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
    const scratchHome = await mkdtemp(join(tmpdir(), 'archon-update-probe-'));
    let probe: Awaited<ReturnType<UpdateDeps['exec']>>;
    try {
      probe = await deps.exec([staged, 'version'], dirname(staged), { ARCHON_HOME: scratchHome });
    } finally {
      await rm(scratchHome, { recursive: true, force: true });
    }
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
    const commands = this.pluginCommands(tag);
    if (commands.length === 0) {
      steps.record('plugins', 'skipped', 'no provider or first-party plugin installed');
      return deps.now();
    }
    const failed: Command[] = [];
    const output: string[] = [];
    for (const command of commands) {
      const result = await deps.exec(command.argv, command.cwd);
      if (result.code === 0) continue;
      failed.push(command);
      output.push(tail(result));
    }
    if (failed.length > 0)
      steps.fail('plugins', `failed: ${showOperation(failed)}`, output.join('\n'));
    steps.record('plugins', 'done', showOperation(commands));
    return deps.now();
  }

  checks(): Check[] {
    return [];
  }

  handSteps(): Command[] {
    return this.steps.passed('plugins') ? [] : this.pluginCommands(this.tag);
  }

  subjectAfterChange(): string {
    return `archon at ${this.install.executable} is now ${this.tag}, but the update did not finish.`;
  }

  /** The old binary back in place, then the plugins at its version, stopping if either fails. */
  back(): { to: string; steps: Command[] } {
    const { install, previous } = this;
    const to = `v${install.version}`;
    const restore: Command =
      process.platform === 'win32'
        ? {
            argv: [
              'Move-Item',
              '-LiteralPath',
              previous,
              '-Destination',
              install.executable,
              '-Force',
              '-ErrorAction',
              'Stop',
            ],
            cwd: install.invokedFrom,
            kind: 'cmdlet',
          }
        : { argv: ['mv', '-f', previous, install.executable], cwd: install.invokedFrom };
    return { to, steps: [restore, ...this.pluginCommands(to)] };
  }

  updated(): string {
    return `Updated to ${this.tag}`;
  }

  async discard(): Promise<void> {
    // After the swap the staged file is the executable; this removes it only when it is left.
    await rm(this.staged, { force: true });
  }
}
