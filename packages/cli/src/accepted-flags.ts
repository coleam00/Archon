/**
 * The flags and the words each command mode reads: the one decision the dispatch guard checks argv
 * against (`modeOf`, read by `rejectFlags`), so a flag another mode reads, or a word too many, is
 * refused before anything starts instead of being parsed and dropped. The parser accepts every
 * flag of every command (`cliArgOptions`) and any number of words; this is what narrows both per
 * mode.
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

/** The word count of a command that takes free words or a list. */
const ANY_WORDS = Number.POSITIVE_INFINITY;

/**
 * The subcommands of the two commands whose flags are one `COMMANDS` row, each with the most
 * words it reads after it. Both always answer with a JSON document of their own, so they refuse
 * an unknown subcommand themselves.
 */
export const OWN_DOCUMENT_SUBCOMMANDS = {
  forge: Object.fromEntries(forgeSubcommands.map(word => [word, 0])),
  state: { get: 1, put: 1, patch: 1, log: 1, delete: 1, list: 0, claim: 0 },
} as const satisfies Readonly<Record<string, Readonly<Record<string, number>>>>;

interface CommandRow {
  /** The non-global flags it reads. */
  flags: Flags;
  /** The most words it reads after its path, or that number for each of its subcommands. */
  words: number | Readonly<Record<string, number>>;
}

/**
 * The flags and the number of words each command mode reads, by path: the words after `archon`.
 * An operator operation's are its declaration's (`operationFlags`, `cli.word`), not listed here.
 *
 * A key is a path that runs something. A word that only groups others, such as `trigger`, is
 * not one: it exists because longer paths begin with it (`declaredCommand`), and the guard
 * refuses it bare. A path missing here is therefore refused as unknown.
 *
 * A path lists `json` when it prints JSON, with or without the flag; the guard refuses `--json`
 * everywhere else.
 */
export const COMMANDS: Readonly<Record<string, CommandRow>> = {
  'ai alias list': { flags: ['json'], words: 0 },
  'ai alias set': { flags: ['scope', 'effort'], words: 3 },
  'ai alias unset': { flags: ['scope'], words: 1 },
  'ai default': { flags: ['scope'], words: 2 },
  'ai key set': { flags: ['name'], words: 1 },
  'ai login': { flags: ['name', 'token'], words: 1 },
  'ai logout': { flags: ['name'], words: 1 },
  'ai tier list': { flags: ['json'], words: 0 },
  'ai tier set': { flags: ['scope', 'effort'], words: 3 },
  'ai tier unset': { flags: ['scope'], words: 1 },
  'auth github': { flags: [], words: 0 },
  chat: { flags: ['project'], words: ANY_WORDS },
  continue: { flags: ['json'], words: ANY_WORDS },
  docs: { flags: [], words: 1 },
  doctor: { flags: ['json'], words: 0 },
  'event add': { flags: ['source', 'label', 'labellers', 'json'], words: 1 },
  'event move': { flags: ['from', 'dry-run', 'json'], words: 0 },
  'event remove': { flags: ['source', 'json'], words: 1 },
  'event set': {
    flags: ['source', 'label', 'labellers', 'no-label', 'no-labellers', 'json'],
    words: 1,
  },
  'event source add': { flags: ['json'], words: 1 },
  'event source remove': { flags: ['json'], words: 1 },
  'event source set': { flags: ['every', 'no-observe', 'config', 'json'], words: 1 },
  // One row for all its subcommands (`OWN_DOCUMENT_SUBCOMMANDS`), as `state` has.
  forge: { flags: ['data', 'data-file', 'json'], words: OWN_DOCUMENT_SUBCOMMANDS.forge },
  help: { flags: [], words: ANY_WORDS },
  'home backup-schedule install': {
    flags: ['to', 'keep', 'interval', 'inside-home', 'json'],
    words: 0,
  },
  'home backup-schedule remove': { flags: ['json'], words: 0 },
  'home backup-schedule run': {
    flags: ['to', 'keep', 'inside-home', 'schedule-id', 'json'],
    words: 0,
  },
  'home backup-schedule status': { flags: ['json'], words: 0 },
  'home status': { flags: ['json'], words: 0 },
  // Bare, it prints the usage of the two cleanups, which their mode flags select.
  'isolation cleanup': { flags: ['json'], words: 0 },
  'isolation cleanup schedule install': { flags: ['interval', 'json'], words: 0 },
  'isolation cleanup schedule remove': { flags: ['json'], words: 0 },
  'isolation cleanup schedule run': { flags: [], words: 0 },
  'isolation cleanup schedule status': { flags: ['json'], words: 0 },
  metrics: {
    flags: ['since', 'until', 'subject', 'compare', 'by-model', 'by-dimension', 'project', 'json'],
    words: 1,
  },
  'pack bindings': {
    flags: [
      'repo',
      'host',
      'run-as',
      'out',
      'config',
      'workflow-source',
      'only',
      'labellers',
      'time-zone',
      'source',
      'force',
      'apply',
      'schedule',
      'dry-run',
      'json',
    ],
    words: 1,
  },
  'pack graph': { flags: ['workflow-source', 'json'], words: 1 },
  'plugin add': { flags: [], words: 1 },
  'plugin check': { flags: ['json'], words: 1 },
  'plugin copy': { flags: [], words: 1 },
  'plugin list': { flags: ['updates', 'json'], words: 0 },
  'plugin remove': { flags: [], words: 1 },
  'plugin search': { flags: ['kind', 'json'], words: ANY_WORDS },
  'plugin update': { flags: [], words: 1 },
  'project config': { flags: ['json'], words: 1 },
  'provider add': { flags: [], words: ANY_WORDS },
  'script preload': { flags: ['out', 'check', 'json'], words: 0 },
  'script types': { flags: ['out', 'check', 'json'], words: 0 },
  serve: { flags: ['port', 'download-only', 'no-wake'], words: 0 },
  setup: { flags: ['scope', 'force', 'providers', 'spawn'], words: 0 },
  'skill add': { flags: ['pack'], words: 1 },
  'skill export': { flags: ['out'], words: 0 },
  'start execute': { flags: ['host'], words: 1 },
  'start inspect': { flags: ['json'], words: 1 },
  state: { flags: [...STATE_FLAGS, 'json'], words: OWN_DOCUMENT_SUBCOMMANDS.state },
  'telemetry no-match': { flags: [], words: 0 },
  'telemetry reset': { flags: [], words: 0 },
  'telemetry status': { flags: [], words: 0 },
  'tracker sync': { flags: ['json'], words: 0 },
  'trigger add': { flags: ['json'], words: 1 },
  'trigger check': { flags: ['require-bindings', 'json'], words: 0 },
  'trigger drain': { flags: ['host', 'json'], words: 0 },
  'trigger fire': {
    flags: [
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
    words: 0,
  },
  'trigger list': { flags: ['limit', 'json'], words: 0 },
  'trigger remove': { flags: ['json'], words: 1 },
  // An installed timer's job still spells the binding file `--config`.
  'trigger schedule install': { flags: ['binding', 'config', 'json'], words: 0 },
  'trigger schedule remove': { flags: ['binding', 'config', 'json'], words: 0 },
  'trigger schedule status': { flags: ['binding', 'config', 'json'], words: 0 },
  'trigger set': { flags: ['at', 'days', 'time-zone', 'json'], words: 1 },
  'trigger whoami': { flags: ['json'], words: 0 },
  update: {
    flags: [
      'dry-run',
      'ref',
      'backup-dir',
      'workflow-source',
      'wait-minutes',
      'database-backed-up',
      'json',
    ],
    words: 0,
  },
  'user link': { flags: ['move'], words: 2 },
  'user list': { flags: [], words: 0 },
  'user role': { flags: [], words: 2 },
  'validate commands': { flags: ['json'], words: 1 },
  'validate workflows': { flags: ['all', 'workflow-source', 'json'], words: 1 },
  version: { flags: [], words: 0 },
  'workflow artifacts': { flags: [CHAT, 'json'], words: 2 },
  'workflow dry-run': {
    flags: [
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
    words: 1,
  },
  'workflow attention': {
    flags: [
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
    words: 1,
  },
  'workflow event emit': { flags: [CHAT, 'run-id', 'type', 'data'], words: 0 },
  'workflow items': { flags: [CHAT, 'limit', 'since', 'until', 'after', 'json'], words: 0 },
  'workflow list': { flags: ['full', 'json'], words: 1 },
  'workflow logs': { flags: [CHAT, 'follow', 'format'], words: 1 },
  'workflow notice': { flags: ['label', 'json'], words: 1 },
  'workflow result': { flags: [CHAT, 'project-of', 'json'], words: 1 },
  'workflow status': { flags: [CHAT, 'all', 'lost', 'json'], words: 0 },
  'workflow test': { flags: ['json'], words: 1 },
  // And every flag of the `runStart` operation it calls (`COMMAND_OPERATIONS`).
  'workflow try': { flags: ['source', 'json'], words: 0 },
  'workflow types': { flags: ['out', 'check', 'json'], words: 1 },
  'workflow wait': { flags: [CHAT, 'item', 'timeout', 'json'], words: 1 },
  // The installed wake job runs `workflow wake --watch --json`; an earlier version's adds
  // `--sources <file>`, which reads nothing.
  'workflow wake': { flags: ['watch', 'sources', 'json'], words: 0 },
  'workflow wake schedule install': { flags: ['interval', 'json'], words: 0 },
  'workflow wake schedule remove': { flags: ['json'], words: 0 },
  'workflow wake schedule status': { flags: ['json'], words: 0 },
};

/** Declared paths no operator is told about: a removed command, and the installed jobs' argv. */
export const UNADVERTISED_PATHS: readonly string[] = [
  'continue',
  'home backup-schedule run',
  'isolation cleanup schedule run',
];

interface FlagMode {
  selectedBy: CliFlag;
  flags: Flags;
  /** The most words it reads after the path's own. */
  words: number;
}

/**
 * Command modes a flag selects within a path, each with every flag and the number of words it
 * reads, ahead of the path's own mode or its default operation, though not of an operation a
 * flag selects. `attention --watch` streams the queue, so it reads no run id, and the scope flags but no list shape (`--sort`, `--count-by`) and no window
 * (`--since`): the stream starts now. `run --internal-resume-run` is a resume's detached owner
 * (`cliContinueRun`), which continues the run its id names and reads only the rerun request besides.
 * `get --events` prints the run's event rows with `--json`, and without it what `get` prints.
 * `state get --raw` prints the text alone, so it has no JSON.
 */
const FLAG_MODES: Readonly<Record<string, readonly FlagMode[]>> = {
  'workflow attention': [
    {
      selectedBy: 'watch',
      flags: [CHAT, 'project', 'all', 'label', 'watch', 'protocol', 'notices', 'after', 'json'],
      words: 0,
    },
  ],
  'state get': [
    { selectedBy: 'raw', flags: STATE_FLAGS, words: OWN_DOCUMENT_SUBCOMMANDS.state.get },
  ],
  'workflow get': [{ selectedBy: 'events', flags: ['events', 'throughput', 'json'], words: 1 }],
  'workflow run': [
    {
      selectedBy: 'internal-resume-run',
      flags: ['internal-resume-run', 'internal-resume-rerun'],
      words: 0,
    },
  ],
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
  const own = Object.keys(COMMANDS).flatMap(path =>
    hasOwnDocument(path)
      ? Object.keys(OWN_DOCUMENT_SUBCOMMANDS[path]).map(word => `${path} ${word}`)
      : [path]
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
 * mode by its path, or an operator operation by its CLI address. `reads` is the most positionals
 * it reads, the words of its own path included.
 */
export type CommandMode =
  | { kind: 'command'; path: string; flags: ReadonlySet<string>; reads: number }
  | {
      kind: 'operation';
      /** The operation's name on its table. */
      name: string;
      path: string;
      cli: CliAddress;
      readOnly: boolean;
      flags: ReadonlySet<string>;
      reads: number;
    };

/**
 * The mode `archon <positionals>` with these flags runs: the one decision of what an invocation
 * runs, which dispatch and the project gate route by, and of which flags and how many words it
 * accepts, which the dispatch guard enforces and the tests check help against. The operation
 * argv selects (`operationOf`), unless it is the path's default and a flag selects a command mode there (`FLAG_MODES`); else the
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
      // `command` is the first two words.
      reads: 2 + flagMode.words,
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
      reads: cli.command.length + (cli.word === undefined ? 0 : 1),
    };
  }
  const declared = declaredCommand(positionals, declarations);
  const [first, subcommand] = declared.path;
  const path = hasOwnDocument(first) ? first : declared.path.join(' ');
  const row = Object.hasOwn(COMMANDS, path) ? COMMANDS[path] : undefined;
  if (row === undefined) return undefined;
  const flags = new Set([...GLOBAL_FLAGS, ...commandFlags(path, row.flags)]);
  // A missing or unknown subcommand of these two is their own to refuse, whatever follows it.
  const words =
    typeof row.words === 'number' ? row.words : (row.words[subcommand ?? ''] ?? ANY_WORDS);
  return { kind: 'command', path, flags, reads: declared.path.length + words };
}

/**
 * The command modes `path` and the paths under it run without a flag that selects another
 * (`trigger schedule`: its install, remove and status), operator operations left out.
 */
export function commandModesOf(path: string): Extract<CommandMode, { kind: 'command' }>[] {
  const under = Object.keys(COMMANDS).filter(other => other.startsWith(`${path} `));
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
    Object.entries(COMMANDS).map(([path, { flags }]) => [path, commandFlags(path, flags)])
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

/** What to use instead of a word too many, by mode path, where a command has more to say. */
export const WORD_HINTS: Readonly<Record<string, string>> = {
  doctor: 'To check another directory, use --cwd <dir>.',
  'trigger check':
    'It checks the files registered in the triggers directory; archon trigger add <file> registers one.',
  update: 'To choose a version, use --ref <ref>.',
  'workflow status': 'To show a single run, use: archon workflow get <run-id>',
  'workflow try': 'Name the workflow with --workflow.',
};

/**
 * The commands that store a credential, by mode path, each with how it takes the credential. A
 * word too many there may be the credential itself, so its refusal never repeats the word.
 */
export const CREDENTIAL_COMMANDS: Readonly<Record<string, string>> = {
  'ai key set': 'Pipe the key on stdin, or paste it at the prompt.',
  'ai login':
    'With --token, pipe the setup token on stdin or paste it at the prompt; without it, sign in at the address it prints.',
  'auth github': 'Sign in at the address it prints.',
  setup: 'It asks for each credential at a prompt.',
};
