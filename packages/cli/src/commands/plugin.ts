/**
 * `archon plugin search | check | add | update | remove | list | copy`.
 *
 * GitHub is the registry of published plugins: a plugin is `owner/repo[/path]` (where its
 * `archon-plugin.json` lives) and a version is a tag. Resolution uses
 * `git ls-remote`, the `releases/latest` redirect, raw file downloads and
 * `git fetch`, never the GitHub API, so a public plugin needs no token and has no
 * API rate limit. Git's own credential setup applies to its calls, so a workflow
 * pack also installs from a private repository that the operator's git can read.
 *
 * - `kind: forge`, `provider`, or `chat`: the executable comes from the release assets and lands in
 *   the plugins directory (`plugin-binary.ts`). No `@tag` means the latest release.
 * - `kind: workflow-pack`: the tag, or the default branch head, is fetched with
 *   git at depth 1 and the plugin directory of that commit becomes one installed
 *   tree that workflow discovery reads (`plugin-pack.ts`).
 *
 * A workflow pack also installs from a folder on this machine, as it is at that moment. Its id is
 * `<owner>/<name>` from its manifest, and `update` reads the folder again.
 */
import { isAttachmentVerb } from '../attachment-commands';
import { fail, unservedCommand } from '../routes/context';
import { targetFolder } from '../utils/plugin-target';
import { parsePluginRef } from '@archon/core/plugins/source';
import type { PluginCommandEnvironment } from '@archon/core/plugins/common';
import { addFolderPack, installPlugin } from './plugin-install';
import {
  copyBundledPack,
  copyPlugin,
  listPlugins,
  removePlugin,
  type ListOptions,
} from './plugin-installed';
import { checkPlugin } from './plugin-check';
import { searchPlugins, type SearchOptions } from './plugin-search';
import { reportInstalled } from './plugin-telemetry';
import { withPluginMutationLock } from './plugin-mutation-lock';
import type { PlainExit } from '../utils/exit-codes';
import { WrongUse } from '../utils/wrong-use';

async function install(
  action: 'add' | 'update',
  target: string,
  env: PluginCommandEnvironment
): Promise<void> {
  const folder = action === 'add' ? await targetFolder(target, env.projectDir) : undefined;
  if (folder !== undefined) {
    await addFolderPack(folder, env);
    return;
  }
  const ref = parsePluginRef(target);
  const { kind, readAnonymously } = await installPlugin(
    ref,
    action === 'add' ? 'install' : 'update',
    env
  );
  reportInstalled({ pluginId: ref.id, kind, action, readAnonymously }, env);
}

/**
 * Exact arity: an ignored extra argument would install something the operator did not ask for,
 * or silently drop a second plugin.
 */
function takesArguments(verb: string, args: readonly string[]): boolean {
  if (verb === 'search') return true;
  if (verb === 'list') return args.length === 0;
  return args.length === 1 && args[0] !== '';
}

export async function pluginCommand(
  subcommand: string | undefined,
  args: readonly string[],
  env: PluginCommandEnvironment,
  options: ListOptions & SearchOptions = {}
): Promise<PlainExit> {
  if (!isAttachmentVerb('plugin', subcommand))
    return unservedCommand({ positionals: ['plugin', subcommand ?? ''] });
  if (!takesArguments(subcommand, args)) throw new WrongUse();
  const [target = ''] = args;
  try {
    if (subcommand === 'list') {
      await listPlugins(env, options);
      return 0;
    }
    if (subcommand === 'search') {
      await searchPlugins(args, env, options);
      return 0;
    }
    if (subcommand === 'check') return await checkPlugin(target, env, options);
    // A bundled pack's name is one path segment, which no plugin id is.
    if (subcommand === 'copy' && !target.includes('/')) {
      await withPluginMutationLock(env.pluginsDir, () => copyBundledPack(target, env));
      return 0;
    }
    if (subcommand === 'add' || subcommand === 'update') {
      await withPluginMutationLock(env.pluginsDir, () => install(subcommand, target, env));
      return 0;
    }
    const ref = parsePluginRef(target);
    switch (subcommand) {
      case 'remove':
      case 'copy':
        if (ref.tag) throw new Error(`${subcommand} takes a plugin id without @tag: ${ref.id}`);
        await withPluginMutationLock(env.pluginsDir, () =>
          subcommand === 'remove' ? removePlugin(ref, env) : copyPlugin(ref, env)
        );
        break;
      default:
        throw new Error(`Unhandled plugin subcommand: ${subcommand satisfies never}`);
    }
    return 0;
  } catch (error) {
    return await fail(options.json, `Error: ${(error as Error).message}`);
  }
}
