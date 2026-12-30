/**
 * The flags each command mode reads: the one decision the dispatch guard checks argv against
 * (`modeOf`, read by `rejectUndeclaredFlag`), so a flag another mode reads is refused before
 * anything starts instead of being parsed and dropped. The parser accepts every flag of every
 * command (`cliArgOptions`); this is what narrows it per mode.
 *
 * Pure: no I/O and no command code, so dispatch stays light.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { CliAddress } from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-declarations';
import { type CliFlag, GLOBAL_FLAGS } from './args';
import { type Declarations, operationFlags, operationOf } from './routes/operator-operations';

type Flags = readonly CliFlag[];

/** Every gated workflow command that resolves a run or project reads the chat project scope. */
const CHAT = CHAT_PROJECT_ID_ARG;

/** The flags the `state` commands read besides `--json`. */
const STATE_FLAGS = [
  'if-revision',
  'limit',
  'prefix',
  'project',
  'install',
  'raw',
  'values',
  'lease',
  'release-lease',
  'held',
] as const satisfies Flags;

/**
 * The non-global flags each command mode reads, by path: the words after `archon`. An operator
 * operation's flags are its declaration's (`operationFlags`), not listed here.
 *
 * A path lists `json` when a command it serves prints JSON, with or without the flag; the guard
 * refuses `--json` everywhere else. A bare word such as `trigger` lists it when a command under
 * it does, so a missing or mistyped subcommand is still named, in JSON.
 */
export const COMMAND_FLAGS: Readonly<Record<string, Flags>> = {
  ai: ['json'],
  // `ai alias` and `ai tier` are each one command in help, so the bare words list every flag
  // their subcommands read.
  'ai alias': ['scope', 'effort', 'json'],
  'ai alias list': ['json'],
  'ai alias set': ['scope', 'effort'],
  'ai alias unset': ['scope'],
  'ai capacity': ['json'],
  'ai default': ['scope'],
  'ai key': ['name'],
  'ai login': ['name', 'token'],
  'ai logout': ['name'],
  'ai tier': ['scope', 'effort', 'json'],
  'ai tier list': ['json'],
  'ai tier set': ['scope', 'effort'],
  'ai tier unset': ['scope'],
  auth: [],
  chat: ['project'],
  continue: ['json'],
  docs: [],
  doctor: ['json'],
  event: ['json'],
  'event add': ['source', 'label', 'labellers', 'json'],
  'event move': ['from', 'dry-run', 'json'],
  'event remove': ['source', 'json'],
  'event set': ['source', 'label', 'labellers', 'no-label', 'no-labellers', 'json'],
  'event source': ['json'],
  'event source set': ['every', 'no-observe', 'config', 'json'],
  forge: ['data', 'data-file', 'json'],
  help: [],
  home: ['json'],
  // remove and status take no flag of their own; run is the installed job's own argv.
  'home backup-schedule': ['json'],
  'home backup-schedule install': ['to', 'keep', 'interval', 'inside-home', 'json'],
  'home backup-schedule run': ['to', 'keep', 'inside-home', 'schedule-id', 'json'],
  isolation: ['json'],
  // Bare, it prints the usage of the two cleanups, which their mode flags select.
  'isolation cleanup': ['json'],
  // remove and status take no flag of their own; only install reads --interval.
  'isolation cleanup schedule': ['json'],
  'isolation cleanup schedule install': ['interval', 'json'],
  metrics: ['since', 'until', 'subject', 'compare', 'by-model', 'by-dimension', 'project', 'json'],
  pack: ['json'],
  'pack bindings': [
    'repo',
    'host',
    'run-as',
    'out',
    'config',
    'workflow-source',
    'only',
    'labellers',
    'source',
    'force',
    'apply',
    'schedule',
    'dry-run',
    'json',
  ],
  'pack graph': ['workflow-source', 'json'],
  plugin: ['json'],
  'plugin add': [],
  'plugin check': ['json'],
  'plugin copy': [],
  'plugin list': ['updates', 'json'],
  'plugin remove': [],
  'plugin search': ['kind', 'json'],
  'plugin update': [],
  project: ['json'],
  provider: [],
  script: ['out', 'check', 'json'],
  serve: ['port', 'download-only', 'no-wake'],
  setup: ['scope', 'force', 'providers', 'spawn'],
  skill: [],
  'skill add': ['pack'],
  'skill export': ['out'],
  state: [...STATE_FLAGS, 'json'],
  telemetry: [],
  tracker: ['json'],
  trigger: ['json'],
  'trigger check': ['require-bindings', 'json'],
  'trigger drain': ['host', 'json'],
  'trigger execute': ['host'],
  'trigger fire': [
    'binding',
    'rule',
    'project',
    'config',
    'model',
    'delivery-id',
    'inputs',
    'input',
    'item',
    'no-item',
    'priority',
    'json',
  ],
  'trigger list': ['limit', 'json'],
  // An installed timer's job still spells the binding file `--config`.
  'trigger schedule': ['binding', 'config', 'json'],
  update: [
    'dry-run',
    'ref',
    'backup-dir',
    'workflow-source',
    'wait-minutes',
    'database-backed-up',
    'json',
  ],
  user: ['move'],
  validate: ['json'],
  'validate workflows': ['all', 'workflow-source', 'json'],
  version: [],
  workflow: ['json'],
  'workflow artifacts': [CHAT, 'json'],
  'workflow dry-run': [
    'message',
    'input',
    'input-file',
    'model',
    'config',
    'stubs',
    'stubs-init',
    'default-stubs',
    'exec-code',
    'json',
  ],
  'workflow attention': [
    CHAT,
    'project',
    'all',
    'label',
    'sort',
    'count-by',
    'since',
    'watch',
    'protocol',
    'notices',
    'after',
    'json',
  ],
  'workflow event': [CHAT, 'run-id', 'type', 'data'],
  'workflow get': [CHAT, 'events', 'throughput', 'json'],
  'workflow items': [CHAT, 'limit', 'since', 'until', 'after', 'json'],
  'workflow list': ['full', 'json'],
  'workflow logs': [CHAT, 'follow', 'format'],
  'workflow notice': ['label', 'json'],
  'workflow result': [CHAT, 'project-of', 'json'],
  'workflow runs': [
    CHAT,
    'all',
    'status',
    'limit',
    'open',
    'item',
    'item-of',
    'throughput',
    'json',
  ],
  'workflow status': [CHAT, 'events', 'all', 'lost', 'json'],
  'workflow test': ['json'],
  // And every flag of the `runStart` operation it calls (`COMMAND_OPERATIONS`).
  'workflow try': ['source', 'json'],
  'workflow types': ['out', 'check', 'json'],
  'workflow wait': [CHAT, 'item', 'timeout', 'json'],
  // The installed wake job runs `workflow wake --watch --json`; an earlier version's adds
  // `--sources <file>`, which reads nothing.
  'workflow wake': ['watch', 'sources', 'json'],
  // remove and status take no flag of their own; only install reads --interval.
  'workflow wake schedule': ['json'],
  'workflow wake schedule install': ['interval', 'json'],
};

/**
 * Command modes a flag selects within a path, each with every flag it reads, ahead of the
 * path's own mode or its default operation, though not of an operation a flag selects. `attention --watch` streams the queue, so it
 * reads the scope flags but no list shape (`--sort`, `--count-by`) and no window
 * (`--since`): the stream starts now. `run --internal-resume-run` is a resume's detached owner
 * (`cliContinueRun`), which continues the run its id names and reads no other flag.
 * `state get --raw` prints the text alone, so it has no JSON.
 */
const FLAG_MODES: Readonly<Record<string, { selectedBy: CliFlag; flags: Flags }>> = {
  'workflow attention': {
    selectedBy: 'watch',
    flags: [CHAT, 'project', 'all', 'label', 'watch', 'protocol', 'notices', 'after', 'json'],
  },
  'state get': { selectedBy: 'raw', flags: STATE_FLAGS },
  'workflow run': { selectedBy: 'internal-resume-run', flags: ['internal-resume-run'] },
};

/**
 * Command paths that call an operator operation as their own work, and so read its flags
 * besides theirs: `workflow try` is `runStart` on a local checkout.
 */
export const COMMAND_OPERATIONS: Readonly<Record<string, OperatorOperationName>> = {
  'workflow try': 'runStart',
};

/** The flags command path `path` reads: its own, and those of the operation it calls. */
function commandFlags(path: string, flags: Flags): readonly string[] {
  const operation = Object.hasOwn(COMMAND_OPERATIONS, path) ? COMMAND_OPERATIONS[path] : undefined;
  return operation === undefined
    ? flags
    : [...flags, ...operationFlags(operatorDeclarations[operation].cli)];
}

/** The top-level commands a CLI serving these operations declares: any other word is unknown. */
export function commandWords(declarations: Declarations = operatorDeclarations): Set<string> {
  return new Set([
    ...Object.keys(COMMAND_FLAGS).map(path => path.split(' ')[0]),
    ...Object.values(declarations).map(({ cli }) => cli.command[0]),
  ]);
}

/** The `workflow` subcommands a CLI serving these operations dispatches, sorted. */
export function workflowSubcommands(declarations: Declarations = operatorDeclarations): string[] {
  const paths = [
    ...Object.keys(COMMAND_FLAGS),
    ...Object.values(declarations).map(({ cli }) => cli.command.join(' ')),
  ];
  const names = paths.flatMap(path => {
    const [command, subcommand] = path.split(' ');
    return command === 'workflow' && subcommand !== undefined ? [subcommand] : [];
  });
  return [...new Set(names)].sort();
}

/**
 * The mode an invocation runs, with every flag it accepts, global flags included: a command
 * mode by its path, or an operator operation by its CLI address.
 */
export type CommandMode =
  | { kind: 'command'; path: string; flags: ReadonlySet<string> }
  | { kind: 'operation'; path: string; cli: CliAddress; flags: ReadonlySet<string> };

/** An operation its path runs when no flag selects another: `workflow run` is `runStart`. */
function isPathDefault(cli: CliAddress): boolean {
  return cli.selectedBy === undefined && cli.modeFlag === undefined;
}

/**
 * The mode `archon <positionals>` with these flags runs: the one decision of which flags an
 * invocation accepts, which the dispatch guard enforces and the help test checks help
 * against. The operation argv selects, chosen as dispatch chooses it (`operationOf`), unless
 * it is the path's default and a flag selects a command mode there (`FLAG_MODES`); else the
 * command mode of the longest declared path argv's first four positionals begin with. A path
 * lists every flag it reads (with those of the operation it calls, `COMMAND_OPERATIONS`), and
 * inherits none from a shorter path. Undefined when the command itself is undeclared: that is refused
 * as an unknown command.
 */
export function modeOf(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations: Declarations = operatorDeclarations
): CommandMode | undefined {
  const command = positionals.slice(0, 2).join(' ');
  const flagMode = Object.hasOwn(FLAG_MODES, command) ? FLAG_MODES[command] : undefined;
  const operation = operationOf(declarations, positionals, values);
  const cli = operation === undefined ? undefined : declarations[operation].cli;
  // A flag-selected operation outranks a flag mode; a flag mode outranks the path's default.
  if (
    flagMode !== undefined &&
    values[flagMode.selectedBy] !== undefined &&
    (cli === undefined || isPathDefault(cli))
  )
    return {
      kind: 'command',
      path: `${command} --${flagMode.selectedBy}`,
      flags: new Set([...GLOBAL_FLAGS, ...flagMode.flags]),
    };
  if (cli !== undefined) {
    // Every operation prints its result or its refusal as JSON, as its usage says (`operationSpec`).
    const flags = new Set([...GLOBAL_FLAGS, 'json', ...operationFlags(cli)]);
    return { kind: 'operation', path: cli.command.join(' '), cli, flags };
  }
  for (let depth = Math.min(positionals.length, 4); depth > 0; depth--) {
    const path = positionals.slice(0, depth).join(' ');
    const flags = Object.hasOwn(COMMAND_FLAGS, path) ? COMMAND_FLAGS[path] : undefined;
    if (flags === undefined) continue;
    return {
      kind: 'command',
      path,
      flags: new Set([...GLOBAL_FLAGS, ...commandFlags(path, flags)]),
    };
  }
  return undefined;
}

/**
 * The flags some mode of each command path reads, for help: one help entry serves every mode
 * of its path, so it may show any flag one of them reads, and each row says which.
 */
export const ACCEPTED_FLAGS: Readonly<Record<string, readonly string[]>> = (() => {
  const accepted: Record<string, readonly string[]> = Object.fromEntries(
    Object.entries(COMMAND_FLAGS).map(([path, flags]) => [path, commandFlags(path, flags)])
  );
  for (const { cli } of Object.values(operatorDeclarations)) {
    const path = cli.command.join(' ');
    accepted[path] = [...new Set([...(accepted[path] ?? []), ...operationFlags(cli)])];
  }
  return accepted;
})();

/**
 * The flags an operator who typed one probably meant, offered when the path accepts them.
 * `--inputs <file>` is `trigger fire`'s, `--input-file` is `workflow dry-run`'s, and
 * `--base-branch` registers a project where `--base` overrides a run's base.
 */
export const DID_YOU_MEAN: Partial<Record<CliFlag, Flags>> = {
  inputs: ['input', 'input-file'],
  'input-file': ['inputs'],
  'base-branch': ['base'],
};

/** Why a command path refuses `--json`, where it has more to say than that it has no JSON output. */
export const NO_JSON_REASONS: Readonly<Record<string, string>> = {
  'workflow logs':
    'It already prints JSON, one document per line; --format text prints it as text.',
};
