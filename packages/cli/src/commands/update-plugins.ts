/**
 * The plugins whose version follows a release binary's, and how `archon update` brings them
 * to a new release once the binary moved: the new binary's own `archon provider add` for the
 * maintained providers and `archon plugin update <id>@<tag>` for the other first-party binary
 * plugins. Every release-binary move (the quick installer's swap, Homebrew's upgrade) composes
 * this one unit, so which plugins follow the binary, and the commands that bring them along,
 * have one owner.
 */
import {
  FIRST_PARTY_PLUGIN_REPO,
  isBinaryReceipt,
  isMaintainedProviderPlugin,
  isProviderReceipt,
} from '@archon/plugin-manifest';
import type { ReceiptScan } from '@archon/plugin-manifest/store';
import { isMaintainedProvider } from '@archon/provider-contract';
import type { UpdateDeps } from './update';
import { showOperation, tail, type Planned, type Steps } from './update-move';
import type { Command } from './update-report';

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

const NONE = 'no provider or first-party plugin installed';

/** The `plugins` step of a release-binary move: every command runs `UpdateDeps.archon` in `cwd`. */
export class PluginSync {
  private installed: ReturnType<typeof pluginsToUpdate> = {
    providers: [],
    plugins: [],
    untouched: [],
  };

  constructor(
    private readonly deps: UpdateDeps,
    private readonly steps: Steps,
    /** The directory the CLI loaded its environment from. */
    private readonly cwd: string
  ) {}

  /** Read the installed plugins; preflight calls it once. */
  async read(): Promise<void> {
    this.installed = pluginsToUpdate(await this.deps.installedPlugins());
  }

  /** The maintained providers installed, as `provider add` and the installer take them. */
  get providers(): string[] {
    return this.installed.providers;
  }

  /** Preflight's lines about the plugins. */
  describe(tag: string): string[] {
    const { providers, plugins, untouched } = this.installed;
    const named = [...providers.map(id => `provider ${id}`), ...plugins];
    return [
      named.length > 0 ? `plugins to bring to ${tag}: ${named.join(', ')}` : NONE,
      ...(untouched.length > 0 ? [`plugins left as they are: ${untouched.join(', ')}`] : []),
    ];
  }

  /** The first-party plugin updates to `tag`, as the plugins step runs them. */
  updates(tag: string): Command[] {
    return this.installed.plugins.map(id => ({
      argv: this.deps.archon('plugin', 'update', `${id}@${tag}`),
      cwd: this.cwd,
    }));
  }

  /**
   * What the plugins step runs to bring the plugins to `tag`: the providers, then the other
   * first-party plugins. One list serves the step, its retry and a way back.
   */
  commands(tag: string): Command[] {
    const { providers } = this.installed;
    return [
      ...(providers.length > 0
        ? [{ argv: this.deps.archon('provider', 'add', ...providers), cwd: this.cwd }]
        : []),
      ...this.updates(tag),
    ];
  }

  /** The dry run's plugins step. */
  planned(tag: string): Planned {
    const commands = this.commands(tag);
    return { name: 'plugins', summary: commands.length > 0 ? showOperation(commands) : NONE };
  }

  /** Run every command, then record the step; a failure names each command that failed. */
  async apply(tag: string): Promise<void> {
    const commands = this.commands(tag);
    if (commands.length === 0) {
      this.steps.record('plugins', 'skipped', NONE);
      return;
    }
    const failed: Command[] = [];
    const output: string[] = [];
    for (const command of commands) {
      const result = await this.deps.exec(command.argv, command.cwd);
      if (result.code === 0) continue;
      failed.push(command);
      output.push(tail(result));
    }
    if (failed.length > 0)
      this.steps.fail('plugins', `failed: ${showOperation(failed)}`, output.join('\n'));
    this.steps.record('plugins', 'done', showOperation(commands));
  }

  /** The plugin commands left to run by hand, once the update stopped. */
  handSteps(tag: string): Command[] {
    return this.steps.passed('plugins') ? [] : this.commands(tag);
  }
}
