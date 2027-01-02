/**
 * What `archon pack bindings` writes for: the flags as given, and a default on this
 * machine for each of `--host`, `--run-as`, `--cwd` and `--out` the operator left out.
 */
import { join, resolve } from 'node:path';
import {
  assertCheckoutRemote,
  ProjectRegistrationError,
} from '@archon/core/services/registration-remote';
import { installRemoteAliases } from '@archon/core/services/remote-aliases';
import { getTriggersPath } from '@archon/core/workflows/trigger-files';
import { installTriggerHost } from '@archon/core/workflows/trigger-host';
import { sameForgeLogin } from '@archon/forge';
import { findRepoRoot } from '@archon/git';
import { getEventsPath } from '@archon/core/workflows/event-files';
import { getHomeBindingsPath } from '@archon/paths/archon-paths';
import { isPathInside } from '@archon/paths';
import { sameDirectory } from '@archon/paths/canonical-path';
import { parseGitRemote } from '@archon/paths/git-remote';
import { createCliCommandHost, createCliStoreReader } from '../utils/command-host';
import { WrongUse } from '../utils/wrong-use';
import { clockSettingsOf } from './clock-flags';
import type { Generated } from './pack-next-steps';

/** The flags of the `pack` commands. Every path is absolute. */
export interface PackBindingsOptions {
  /**
   * `--cwd`: the checkout the bindings launch in, and where the pack is discovered from.
   * Omitted, `pack graph` reads the current directory and `pack bindings` the checkout
   * that holds it, when one of its remotes is `--repo`.
   */
  cwd?: string;
  repo?: string;
  host?: string;
  runAs?: string;
  out?: string;
  /**
   * The default run config of the written bindings' starts (`launch.configSource`). A start
   * on an item that records a config runs on that one instead.
   */
  config?: string;
  /** Where the pack's workflows are discovered when it does not live in the checkout. */
  workflowSource?: string;
  only?: string;
  /**
   * `--labellers <login,...>`: the forge logins that alone may start the written label
   * bindings by adding their label. The install's own list, kept in the `settings` of the
   * registered bindings, apart from what the pack generates, so a later apply needs no flag.
   */
  labellers?: string;
  /**
   * `--time-zone`: the zone the written clock bindings read their times in, this machine's when
   * left out. Kept in `settings`, as the labellers are.
   */
  timeZone?: string;
  /**
   * `--source`, with `--apply` only: the event source for the pack's event bindings the install
   * does not have yet. One it has stays with its source.
   */
  source?: string;
  force?: boolean;
  /**
   * `--apply`: after writing, bring the triggers directory, the owned event files, `--out` and
   * the installed timers in step with the bindings this pack produces for `--repo` (see `pack-apply`).
   */
  apply?: boolean;
  /** `--schedule`, with `--apply` only: also install the timers the pack added. */
  schedule?: boolean;
  /** `--dry-run`, with `--apply` only: print the plan and write nothing. */
  dryRun?: boolean;
  json?: boolean;
}

export interface Target {
  packKey: string;
  repo: { host: string; path: string };
  hostId: string;
  runAsUserId: string;
  cwd: string;
  outDir: string;
  configSource?: string;
  discoveryCwd?: string;
  /** Who alone may start a label binding written, by forge login; every labeller when absent. */
  labellers?: string[];
  /** The zone `--time-zone` chose; absent without the flag, when a clock binding keeps its own. */
  timeZone?: string;
}

/**
 * The logins `--labellers` names, in the operator's spelling and once each by forge account.
 */
export function parseLabellers(labellers: string): string[] {
  const logins = labellers.split(',').map(login => login.trim());
  if (logins.some(login => login === ''))
    throw new Error(`--labellers must name forge logins separated by commas, such as Wirasm,octo`);
  return logins.filter(
    (login, index) => logins.findIndex(other => sameForgeLogin(other, login)) === index
  );
}

function parseRepo(repo: string): Target['repo'] {
  // The pattern only limits the characters; parseGitRemote decides what is host and what is port.
  const [, host, path] = /^([A-Za-z0-9.:-]+)\/([\w.-]+(?:\/[\w.-]+)+)$/.exec(repo) ?? [];
  const parsed = parseGitRemote(`https://${repo}`);
  // An empty port (`nas.example:`) reads as none, so the authority differs from what was typed.
  if (!host || !path || parsed.kind !== 'git' || parsed.remote.authority !== host)
    throw new Error(
      `--repo must be <host>/<owner>/<name>, such as github.com/acme/widgets or nas.example:3864/acme/widgets`
    );
  const { endpoint, port } = parsed.remote;
  // Stored as typed: the host is in the name and owner of every file already written for it.
  if (port === undefined) return { host, path };
  if (port < 1 || port > 65535)
    throw new Error(`--repo ${repo}: the port in ${host} must be between 1 and 65535`);
  return { host: endpoint, path };
}

/** A flag `pack bindings` left out: the value chosen for it and where it came from. */
interface Default {
  value: string;
  from: string;
}
type Defaulted = Partial<Record<'host' | 'runAs' | 'cwd' | 'out', Default>>;

/**
 * The checkout that holds the current directory, when one of its remotes is `repo`. The
 * bindings launch there, so any other checkout is refused rather than guessed at.
 */
async function currentCheckout(repo: Target['repo']): Promise<string> {
  const here = process.cwd();
  const named = `${repo.host}/${repo.path}`;
  const root = await findRepoRoot(here);
  if (root === null)
    throw new Error(
      `Pass --cwd <checkout of ${named}>: ${here} is not in a git checkout, so the checkout the bindings launch in cannot be chosen for you.`
    );
  // Outside the try: plugins that cannot be read do not mean the checkout has no such remote.
  const remoteAliases = await installRemoteAliases(`https://${named}`);
  try {
    await assertCheckoutRemote(root, `https://${named}`, remoteAliases);
  } catch (error) {
    if (!(error instanceof ProjectRegistrationError)) throw error;
    throw new Error(
      `Pass --cwd <checkout of ${named}>: no remote of ${root} points at ${named}, so the checkout the bindings launch in cannot be chosen for you.`,
      { cause: error }
    );
  }
  // Git prints forward slashes on Windows; a launch cwd is written as a native path.
  return resolve(root);
}

/**
 * The target from the flags, with every omitted one defaulted for this machine: the
 * install's trigger host (`installTriggerHost`), the user `trigger whoami` reports, the
 * checkout of `--repo` around the current directory, and a folder under the Archon home,
 * never in the repository, because the files name this machine's paths and user. An
 * explicit flag always wins.
 */
export async function targetFrom(
  packKey: string,
  options: PackBindingsOptions
): Promise<{ target: Target; defaulted: Defaulted }> {
  if (!options.repo) throw new WrongUse();
  const repo = parseRepo(options.repo);
  const labellers = options.labellers === undefined ? undefined : parseLabellers(options.labellers);
  const { timeZone } = clockSettingsOf({ timeZone: options.timeZone });
  if (options.out !== undefined) {
    const triggersDir = getTriggersPath();
    if (await sameDirectory(options.out, triggersDir)) {
      throw new Error(
        `--out cannot be the triggers directory (${triggersDir}): files written there are active at once. Pass another --out (or omit it for the default under ${getHomeBindingsPath()}) and register trigger files with --apply or \`archon trigger add\`.`
      );
    }
  }
  const defaulted: Defaulted = {};
  const choose = (flag: keyof Defaulted, value: string, from: string): string => {
    defaulted[flag] = { value, from };
    return value;
  };

  let hostId = options.host;
  if (hostId === undefined) {
    // The install's trigger host, which its server and every CLI drain cover, and which its
    // hand starts record on, so the bindings share one queue per resource with them.
    const host = await installTriggerHost(await createCliStoreReader());
    hostId = choose('host', host.hostId, host.from);
  }
  if (
    options.out !== undefined &&
    isPathInside(getEventsPath(), options.out, { includeRoot: true })
  )
    throw new Error(
      `--out ${options.out} is inside ${getEventsPath()}, where every file is registered at once. Write the files elsewhere: --apply registers them.`
    );
  const cwd =
    options.cwd ?? choose('cwd', await currentCheckout(repo), 'the checkout of --repo you are in');
  const outDir =
    options.out ??
    choose('out', join(getHomeBindingsPath(), ...repo.path.split('/')), 'under the Archon home');
  // Choosing your user can create it, and a dry run writes nothing.
  if (options.runAs === undefined && options.dryRun)
    throw new Error(
      '--dry-run writes nothing, and choosing your user for --run-as can create it. Pass --run-as <user-id>: `archon trigger whoami` prints yours.'
    );
  const runAsUserId =
    options.runAs ??
    choose(
      'runAs',
      (await (await createCliCommandHost()).writers.cliRunAsUser()).runAsUserId,
      'your user, as trigger whoami reports'
    );
  return {
    target: {
      packKey,
      repo,
      hostId,
      runAsUserId,
      cwd,
      outDir,
      configSource: options.config,
      discoveryCwd: options.workflowSource,
      ...(labellers === undefined ? {} : { labellers }),
      ...(timeZone === undefined ? {} : { timeZone }),
    },
    defaulted,
  };
}

const FLAGS = [
  ['host', '--host'],
  ['runAs', '--run-as'],
  ['cwd', '--cwd'],
  ['out', '--out'],
] as const;

/** One line per defaulted flag, with where its value came from. */
export function defaultedLines(defaulted: Defaulted): string[] {
  return FLAGS.flatMap(([key, flag]) => {
    const chosen = defaulted[key];
    return chosen === undefined ? [] : [`${flag} defaulted to ${chosen.value} (${chosen.from}).`];
  });
}

/** Refuses a flag that sets something on one kind of binding when none of that kind is written. */
export function assertFlagsUsed(
  { labellers, timeZone }: Target,
  generated: readonly Generated[],
  limited: readonly Generated[]
): void {
  const written = [...new Set(generated.map(item => item.id))].join(', ');
  if (labellers !== undefined && limited.length === 0)
    throw new Error(
      `--labellers limits who may start a binding by adding a label, but none of the bindings written (${written}) is started by a label. Nothing was written.`
    );
  if (timeZone !== undefined && !generated.some(({ kind }) => kind === 'clock'))
    throw new Error(
      `--time-zone sets the time zone of clock bindings, but none of the bindings written (${written}) has a clock. Nothing was written.`
    );
}
