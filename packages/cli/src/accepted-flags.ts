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
import { forgeSubcommands } from './help-table/forge-operations';
import {
  type Declarations,
  isPathDefault,
  operationCall,
  operationFlags,
  operationOf,
} from './routes/operator-operations';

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
 * A key is a path that runs something. A word that only groups others, such as `trigger`, is
 * not one: it exists because longer paths begin with it (`declaredCommand`), and the guard
 * refuses it bare. A path missing here is therefore refused as unknown.
 *
 * A path lists `json` when it prints JSON, with or without the flag; the guard refuses `--json`
 * everywhere else.
 */
export const COMMAND_FLAGS: Readonly<Record<string, Flags>> = {
  'ai alias list': ['json'],
  'ai alias set': ['scope', 'effort'],
  'ai alias unset': ['scope'],
  'ai default': ['scope'],
  'ai key set': ['name'],
  'ai login': ['name', 'token'],
  'ai logout': ['name'],
  'ai tier list': ['json'],
  'ai tier set': ['scope', 'effort'],
  'ai tier unset': ['scope'],
  'auth github': [],
  chat: ['project'],
  continue: ['json'],
  docs: [],
  doctor: ['json'],
  'event add': ['source', 'label', 'labellers', 'json'],
  'event move': ['from', 'dry-run', 'json'],
  'event remove': ['source', 'json'],
  'event set': ['source', 'label', 'labellers', 'no-label', 'no-labellers', 'json'],
  'event source add': ['json'],
  'event source remove': ['json'],
  'event source set': ['every', 'no-observe', 'config', 'json'],
  // One row for all its subcommands (`OWN_DOCUMENT_SUBCOMMANDS`), as `state` has.
  forge: ['data', 'data-file', 'json'],
  help: [],
  'home backup-schedule install': ['to', 'keep', 'interval', 'inside-home', 'json'],
  'home backup-schedule remove': ['json'],
  'home backup-schedule run': ['to', 'keep', 'inside-home', 'schedule-id', 'json'],
  'home backup-schedule status': ['json'],
  'home status': ['json'],
  // Bare, it prints the usage of the two cleanups, which their mode flags select.
  'isolation cleanup': ['json'],
  'isolation cleanup schedule install': ['interval', 'json'],
  'isolation cleanup schedule remove': ['json'],
  'isolation cleanup schedule status': ['json'],
  metrics: ['since', 'until', 'subject', 'compare', 'by-model', 'by-dimension', 'project', 'json'],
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
  'plugin add': [],
  'plugin check': ['json'],
  'plugin copy': [],
  'plugin list': ['updates', 'json'],
  'plugin remove': [],
  'plugin search': ['kind', 'json'],
  'plugin update': [],
  'project config': ['json'],
  'provider add': [],
  'script preload': ['out', 'check', 'json'],
  'script types': ['out', 'check', 'json'],
  serve: ['port', 'download-only', 'no-wake'],
  setup: ['scope', 'force', 'providers', 'spawn'],
  'skill add': ['pack'],
  'skill export': ['out'],
  'start execute': ['host'],
  'start inspect': ['json'],
  state: [...STATE_FLAGS, 'json'],
  'telemetry no-match': [],
  'telemetry reset': [],
  'telemetry status': [],
  'tracker sync': ['json'],
  'trigger add': ['json'],
  'trigger check': ['require-bindings', 'json'],
  'trigger drain': ['host', 'json'],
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
  'trigger remove': ['json'],
  // An installed timer's job still spells the binding file `--config`.
  'trigger schedule install': ['binding', 'config', 'json'],
  'trigger schedule remove': ['binding', 'config', 'json'],
  'trigger schedule status': ['binding', 'config', 'json'],
  'trigger whoami': ['json'],
  update: [
    'dry-run',
    'ref',
    'backup-dir',
    'workflow-source',
    'wait-minutes',
    'database-backed-up',
    'json',
  ],
  'user link': ['move'],
  'user list': [],
  'user role': [],
  'validate commands': ['json'],
  'validate workflows': ['all', 'workflow-source', 'json'],
  version: [],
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
  'workflow event emit': [CHAT, 'run-id', 'type', 'data'],
  'workflow items': [CHAT, 'limit', 'since', 'until', 'after', 'json'],
  'workflow list': ['full', 'json'],
  'workflow logs': [CHAT, 'follow', 'format'],
  'workflow notice': ['label', 'json'],
  'workflow result': [CHAT, 'project-of', 'json'],
  'workflow status': [CHAT, 'all', 'lost', 'json'],
  'workflow test': ['json'],
  // And every flag of the `runStart` operation it calls (`COMMAND_OPERATIONS`).
  'workflow try': ['source', 'json'],
  'workflow types': ['out', 'check', 'json'],
  'workflow wait': [CHAT, 'item', 'timeout', 'json'],
  // The installed wake job runs `workflow wake --watch --json`; an earlier version's adds
  // `--sources <file>`, which reads nothing.
  'workflow wake': ['watch', 'sources', 'json'],
  'workflow wake schedule install': ['interval', 'json'],
  'workflow wake schedule remove': ['json'],
  'workflow wake schedule status': ['json'],
};

/**
 * The subcommands of the two commands whose flags are one `COMMAND_FLAGS` row. Both always
 * answer with a JSON document of their own, so they refuse an unknown word themselves.
 */
export const OWN_DOCUMENT_SUBCOMMANDS = {
  forge: forgeSubcommands,
  state: ['get', 'put', 'patch', 'log', 'delete', 'list', 'claim'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** Declared paths no operator is told about: a removed command, and the installed job's argv. */
export const UNADVERTISED_PATHS: readonly string[] = ['continue', 'home backup-schedule run'];

/**
 * Command modes a flag selects within a path, each with every flag it reads, ahead of the
 * path's own mode or its default operation, though not of an operation a flag selects. `attention --watch` streams the queue, so it
 * reads the scope flags but no list shape (`--sort`, `--count-by`) and no window
 * (`--since`): the stream starts now. `run --internal-resume-run` is a resume's detached owner
 * (`cliContinueRun`), which continues the run its id names and reads no other flag.
 * `get --events` prints the run's event rows with `--json`, and without it what `get` prints.
 * `state get --raw` prints the text alone, so it has no JSON.
 */
const FLAG_MODES: Readonly<Record<string, readonly { selectedBy: CliFlag; flags: Flags }[]>> = {
  'workflow attention': [
    {
      selectedBy: 'watch',
      flags: [CHAT, 'project', 'all', 'label', 'watch', 'protocol', 'notices', 'after', 'json'],
    },
  ],
  'state get': [{ selectedBy: 'raw', flags: STATE_FLAGS }],
  'workflow get': [{ selectedBy: 'events', flags: ['events', 'throughput', 'json'] }],
  'workflow run': [{ selectedBy: 'internal-resume-run', flags: ['internal-resume-run'] }],
};

/**
 * The command that took over from a flag its path no longer reads, by path and flag. The refusal
 * of the flag names it (`rejectUndeclaredFlag`). Spelled from the declaration: CLI startup loads
 * this file and may load no workflow code, so not through `getItemCommand`.
 */
export const REPLACED_FLAGS: Readonly<
  Record<string, Readonly<Partial<Record<CliFlag, string>>> | undefined>
> = {
  'workflow runs': {
    item: operationCall(operatorDeclarations.itemGet.cli, ['project', 'item']),
    'item-of': operationCall(operatorDeclarations.itemGet.cli, ['run']),
  },
};

/** The flags that select a command mode of its own within command path `path`. */
export function flagModesOf(path: string): readonly string[] {
  return (Object.hasOwn(FLAG_MODES, path) ? (FLAG_MODES[path] ?? []) : []).map(
    mode => mode.selectedBy
  );
}

/**
 * The command modes, as `modeOf` names them, that code a dry run or a fixture executes may call:
 * each changes nothing in the install, or acts on the dry run's own store. A path missing here is
 * refused there (`rejectInDryRun`), so a new command is refused until someone adds it. A command
 * that changes the install in one of its uses is left out whole. Operator operations are not
 * listed: their `readOnly` decides.
 */
export const DRY_RUN_COMMANDS: readonly string[] = [
  // Act on the dry run's own store.
  'state',
  'state get --raw',
  'trigger fire',
  'workflow notice',
  // Read the install.
  'ai alias list',
  'ai tier list',
  'doctor',
  'home backup-schedule status',
  'home status',
  'isolation cleanup schedule status',
  'metrics',
  'pack graph',
  'plugin check',
  'plugin list',
  'plugin search',
  'project config',
  'start inspect',
  'telemetry status',
  'trigger check',
  'trigger list',
  'trigger schedule status',
  'trigger whoami',
  'user list',
  'workflow artifacts',
  'workflow attention',
  'workflow attention --watch',
  'workflow get --events',
  'workflow items',
  'workflow list',
  'workflow logs',
  'workflow result',
  'workflow status',
  'workflow wait',
  'workflow wake schedule status',
  // Read or write only a checkout or a folder the call names.
  'continue',
  'docs',
  'help',
  'plugin copy',
  'script preload',
  'script types',
  'skill add',
  'skill export',
  'validate commands',
  'validate workflows',
  'version',
  'workflow dry-run',
  'workflow test',
  'workflow types',
  // Acts on the forge, not on the install.
  'forge',
];

/**
 * The commands off the operator table that a chat member's turn credential may run: reads of
 * runs, and the CLI's own docs, version and help. This list is the only owner of what a member's
 * shell may run outside the table; every operation on the table runs, and the table decides
 * it, as the member. An entry covers every mode of its command.
 */
export const MEMBER_OPEN_READS: readonly string[] = [
  'workflow get',
  'workflow status',
  'workflow logs',
  'workflow wait',
  'workflow attention',
  'workflow artifacts',
  'workflow result',
  'workflow items',
  'workflow list',
  'docs',
  'version',
  'help',
];

/**
 * Whether a chat member's turn credential may run `mode`. An operation counts only where argv
 * selects it: `workflow run --internal-resume-run` is a command mode (`FLAG_MODES`), which
 * continues any run it names unchecked.
 */
export function openToMember(mode: CommandMode): boolean {
  return (
    mode.kind === 'operation' ||
    MEMBER_OPEN_READS.some(read => mode.path === read || mode.path.startsWith(`${read} `))
  );
}

/** Whether code that a dry run or a fixture executes may run `mode`: it cannot change the install. */
export function openToDryRun(mode: CommandMode): boolean {
  return mode.kind === 'operation' ? mode.readOnly : DRY_RUN_COMMANDS.includes(mode.path);
}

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

/** Every path that runs something in a CLI serving these operations: the words after `archon`. */
export function declaredPaths(declarations: Declarations = operatorDeclarations): string[] {
  const own = Object.keys(COMMAND_FLAGS).flatMap(path =>
    hasOwnDocument(path) ? OWN_DOCUMENT_SUBCOMMANDS[path].map(word => `${path} ${word}`) : [path]
  );
  return [...own, ...Object.values(declarations).map(({ cli }) => cli.command.join(' '))];
}

/** Whether `command` answers an unknown word of its own, in its own JSON document. */
export function hasOwnDocument(
  command: string | undefined
): command is keyof typeof OWN_DOCUMENT_SUBCOMMANDS {
  return command !== undefined && Object.hasOwn(OWN_DOCUMENT_SUBCOMMANDS, command);
}

/** Where argv's words lead among the declared paths. */
export interface DeclaredCommand {
  /** The longest declared prefix of the positionals; the words after it name no command. */
  path: string[];
  /** Whether that prefix runs something by itself, and does not only group others. */
  runs: boolean;
  /** The words declared after it, sorted. */
  next: string[];
}

/** Walks `positionals` along the declared paths: the one decision of which command words exist. */
export function declaredCommand(
  positionals: readonly string[],
  declarations?: Declarations
): DeclaredCommand {
  let below = declaredPaths(declarations).map(path => path.split(' '));
  const path: string[] = [];
  for (const word of positionals) {
    const under = below.filter(words => words[path.length] === word);
    if (under.length === 0) break;
    path.push(word);
    below = under;
  }
  const next = new Set(below.flatMap(words => words[path.length] ?? []));
  return { path, runs: below.some(words => words.length === path.length), next: [...next].sort() };
}

/**
 * The mode an invocation runs, with every flag it accepts, global flags included: a command
 * mode by its path, or an operator operation by its CLI address.
 */
export type CommandMode =
  | { kind: 'command'; path: string; flags: ReadonlySet<string> }
  | {
      kind: 'operation';
      /** The operation's name on its table. */
      name: string;
      path: string;
      cli: CliAddress;
      readOnly: boolean;
      flags: ReadonlySet<string>;
    };

/**
 * The mode `archon <positionals>` with these flags runs: the one decision of what an invocation
 * runs, which dispatch and the project gate route by, and of which flags it accepts, which the
 * dispatch guard enforces and the help test checks help against. The operation argv selects (`operationOf`), unless
 * it is the path's default and a flag selects a command mode there (`FLAG_MODES`); else the
 * command mode of the longest declared path the positionals begin with. A path
 * lists every flag it reads (with those of the operation it calls, `COMMAND_OPERATIONS`), and
 * inherits none from a shorter path. Undefined when no path that runs something is named: the
 * words are refused before the flags (`rejectWords`).
 */
export function modeOf(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations: Declarations = operatorDeclarations
): CommandMode | undefined {
  const command = positionals.slice(0, 2).join(' ');
  const flagMode = (Object.hasOwn(FLAG_MODES, command) ? FLAG_MODES[command] : undefined)?.find(
    mode => values[mode.selectedBy] !== undefined
  );
  const operation = operationOf(declarations, positionals, values);
  const declaration = operation === undefined ? undefined : declarations[operation];
  const cli = declaration?.cli;
  // A flag-selected operation outranks a flag mode; a flag mode outranks the path's default.
  if (flagMode !== undefined && (cli === undefined || isPathDefault(cli)))
    return {
      kind: 'command',
      path: `${command} --${flagMode.selectedBy}`,
      flags: new Set([...GLOBAL_FLAGS, ...flagMode.flags]),
    };
  if (operation !== undefined && declaration !== undefined) {
    const { cli, readOnly } = declaration;
    // Every operation prints its result or its refusal as JSON, as its usage says (`operationSpec`).
    const flags = new Set([...GLOBAL_FLAGS, 'json', ...operationFlags(cli)]);
    return {
      kind: 'operation',
      name: operation,
      path: cli.command.join(' '),
      cli,
      readOnly,
      flags,
    };
  }
  const declared = declaredCommand(positionals, declarations);
  const [first] = declared.path;
  const path = hasOwnDocument(first) ? first : declared.path.join(' ');
  if (!Object.hasOwn(COMMAND_FLAGS, path)) return undefined;
  const flags = new Set([...GLOBAL_FLAGS, ...commandFlags(path, COMMAND_FLAGS[path] ?? [])]);
  return { kind: 'command', path, flags };
}

/**
 * The command modes `path` and the paths under it run without a flag that selects another
 * (`trigger schedule`: its install, remove and status), operator operations left out.
 */
export function commandModesOf(path: string): Extract<CommandMode, { kind: 'command' }>[] {
  const under = Object.keys(COMMAND_FLAGS).filter(other => other.startsWith(`${path} `));
  return [path, ...under].flatMap(words => {
    const mode = modeOf(words.split(' '), {});
    return mode?.kind === 'command' ? [mode] : [];
  });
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
