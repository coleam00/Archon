/**
 * Help tables preserve an explicit display order. Commands, flags and examples
 * carry owners so renderHelp can select the matching scoped slice.
 * An empty flag owners array means global help only; scoped-only flags belong
 * to their enclosing command entry.
 *
 * Each command group's rows live in its own help-table/ module. The global index
 * lists the groups' entries in `HELP_GROUPS` order, so each group must stay one
 * contiguous run of the index. Options and examples have their own global order,
 * which interleaves groups, so each is one list (help-table/options.ts, examples.ts).
 */

import { orderedExamples } from './help-table/examples';
import { forgeHelp } from './help-table/forge';
import { installHelp } from './help-table/install';
import { metaHelp } from './help-table/meta';
import { homeHelp } from './help-table/home';
import { metricsHelp } from './help-table/metrics';
import { operatorHelp } from './help-table/operator';
import type { CliAddress } from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-declarations';
import { COMMAND_OPERATIONS, type CommandMode, modeOf } from './accepted-flags';
import { operationFlags } from './routes/operator-operations';
import { kebab } from '@archon/core/operations/operation-names';
import { GLOBAL_FLAGS } from './args';
import { flagsIn, inputFlagRows, OPERATION_FLAG_ROWS, orderedFlags } from './help-table/options';
import { stateHelp } from './help-table/state';
import { trackerHelp } from './help-table/tracker';
import type { ExampleHelp, FlagHelp, FlagOwner, HelpEntry, HelpGroup } from './help-table/types';
import { workflowHelp } from './help-table/workflow';
import { worktreeHelp } from './help-table/worktree';
import {
  COMMAND_EXITS,
  type ExitCode,
  OPERATION_EXITS,
  PLAIN_EXITS,
  REFUSAL_EXIT,
} from './utils/exit-codes';

const HELP_GROUPS: readonly HelpGroup[] = [
  stateHelp,
  metricsHelp,
  homeHelp,
  trackerHelp,
  forgeHelp,
  operatorHelp,
  workflowHelp,
  worktreeHelp,
  installHelp,
  metaHelp,
];

const commandHelp: HelpEntry[] = HELP_GROUPS.flatMap(group => group.entries);

// Every command entry in display order: the global entries, then the scoped-only ones.
export const helpEntries: readonly HelpEntry[] = [
  ...commandHelp,
  ...HELP_GROUPS.flatMap(group => group.scopedOnly ?? []),
];

// Description column in the Commands/Options block. Each line aligns its
// description to this column. Existing entries sit at spec.length <= 35
// (one space separator when padding has no room) or wrap to the next line
// when the spec itself overflows.
const HELP_DESC_COLUMN = 29;
const HELP_SPEC_WRAP_THRESHOLD = 35;

export function formatSpecLine(spec: string, description: string): string {
  const parts = description.split('\n');
  const first = parts[0] ?? '';
  const rest = parts.slice(1);
  let firstLine: string;
  if (spec.length > HELP_SPEC_WRAP_THRESHOLD) {
    // Spec overflows the column: description goes on its own line at col 29.
    firstLine = `  ${spec}\n${' '.repeat(HELP_DESC_COLUMN)}${first}`;
  } else if (spec.length + 2 <= HELP_DESC_COLUMN) {
    // Pad toward col 29, always leaving a separator.
    const pad = ' '.repeat(Math.max(1, HELP_DESC_COLUMN - spec.length - 2));
    firstLine = `  ${spec}${pad}${first}`;
  } else {
    // Spec fills 28–35 chars: one space separator.
    firstLine = `  ${spec} ${first}`;
  }
  const continuations = rest.map(part => ' '.repeat(HELP_DESC_COLUMN) + part).join('\n');
  return continuations ? `${firstLine}\n${continuations}` : firstLine;
}

function ownerKey(owner: FlagOwner): string {
  return `${owner.command}|${owner.subcommand ?? ''}`;
}

/** The words of an entry's command, after `archon`. */
function pathOf(entry: HelpEntry): string[] {
  return [entry.command, ...(entry.subcommand?.split(' ') ?? [])];
}

const operationNames = Object.keys(operatorDeclarations) as OperatorOperationName[];

/** The operator operations an entry's command runs. */
function operationsOf(entry: HelpEntry): OperatorOperationName[] {
  const path = pathOf(entry).join(' ');
  return operationNames.filter(name => operatorDeclarations[name].cli.command.join(' ') === path);
}

/**
 * The rows of the Options blocks of one command, whose entries are `selected`: the rows of the
 * mode a block shows first (`own`).
 * Scoped flags come first so they appear at the top of the scoped Options block: for an
 * operation's block, its input flags from its declaration, then the entry's own; for the
 * command's own block, the other way round. The flags every operation takes come last, so a
 * global row that also covers the command's other modes is the one shown. A row whose flags
 * an earlier row already shows is dropped, so a flag both modes take (`workflow run --branch`)
 * reads in each block as that mode describes it.
 */
function selectFlagsFor(selected: HelpEntry[], own: CommandMode['kind'] = 'operation'): FlagHelp[] {
  const keys = new Set(selected.map(e => ownerKey(e)));
  const operationRows = selected.flatMap(e =>
    operationsOf(e).flatMap(name => inputFlagRows(operatorDeclarations[name].cli))
  );
  const commandRows = [
    ...selected.flatMap(e => (e.kind === 'command' ? (e.scopedFlags ?? []) : [])),
    ...orderedFlags.filter(f => f.owners?.some(o => keys.has(ownerKey(o)))),
  ];
  const rows = [
    ...(own === 'operation'
      ? [...operationRows, ...commandRows]
      : [...commandRows, ...operationRows]),
    ...Object.entries(OPERATION_FLAG_ROWS).flatMap(([flag, row]) =>
      selected.some(e =>
        operationsOf(e).some(name => operationFlags(operatorDeclarations[name].cli).includes(flag))
      )
        ? [row]
        : []
    ),
  ];
  const shown = new Set<string>();
  const specs = new Set<string>();
  return rows.filter(f => {
    const flags = flagsIn(f.spec);
    if (specs.has(f.spec) || (flags.length > 0 && flags.every(flag => shown.has(flag))))
      return false;
    specs.add(f.spec);
    for (const flag of flags) shown.add(flag);
    return true;
  });
}

/** The descriptions of the flags every operation takes the same way, whichever command it is. */
const OPERATION_FLAG_TEXTS: ReadonlySet<string> = new Set(
  Object.values(OPERATION_FLAG_ROWS).map(row => row.description)
);

/** `status|runs`, or with each command's own word, `workflow status|runs, trigger fire`. */
function ownersLabel(owners: readonly FlagOwner[], withCommand: boolean): string {
  const subcommands = new Map<string, string[]>();
  for (const { command, subcommand } of owners)
    subcommands.set(command, [
      ...(subcommands.get(command) ?? []),
      ...(subcommand ? [subcommand] : []),
    ]);
  return [...subcommands]
    .map(([command, words]) =>
      [...(withCommand ? [command] : []), ...(words.length > 0 ? [words.join('|')] : [])].join(' ')
    )
    .join(', ');
}

/**
 * The rows of several commands as one list, a flag's spec once: each description the commands
 * give it, after the commands it is about, so no command's meaning stands for another's. A
 * description needs no label when `shared` says it holds for all of them, when no command owns
 * the row, or when every operation takes the flag the same way.
 */
function mergeFlags(
  rows: readonly FlagHelp[],
  shared: (owners: readonly FlagOwner[]) => boolean,
  withCommand: boolean
): FlagHelp[] {
  const bySpec = new Map<string, Map<string, FlagOwner[]>>();
  for (const { spec, description, owners = [] } of rows) {
    const meanings = bySpec.get(spec) ?? new Map<string, FlagOwner[]>();
    meanings.set(description, [...(meanings.get(description) ?? []), ...owners]);
    bySpec.set(spec, meanings);
  }
  return [...bySpec].map(([spec, meanings]) => ({
    spec,
    description: [...meanings]
      .map(([description, owners]) =>
        owners.length === 0 || OPERATION_FLAG_TEXTS.has(description) || shared(owners)
          ? description
          : `${ownersLabel(owners, withCommand)}: ${description}`
      )
      .join('\n'),
  }));
}

/** The rows of a group's help: those of each command in `entries`, as its own help has them. */
function groupFlags(entries: readonly HelpEntry[]): FlagHelp[] {
  const commands = new Map<string, HelpEntry[]>();
  for (const entry of entries) {
    if (entry.kind === 'group') continue;
    commands.set(ownerKey(entry), [...(commands.get(ownerKey(entry)) ?? []), entry]);
  }
  const rows = [...commands.values()].flatMap(own =>
    selectFlagsFor(own).map(({ spec, description }) => ({
      spec,
      description,
      owners: own.slice(0, 1),
    }))
  );
  const ofOperations = (row: FlagHelp): boolean => OPERATION_FLAG_TEXTS.has(row.description);
  return mergeFlags(
    [...rows.filter(row => !ofOperations(row)), ...rows.filter(ofOperations)],
    owners => owners.length === commands.size,
    false
  );
}

function selectExamplesFor(selected: HelpEntry[]): ExampleHelp[] {
  // An example owned by a command alone belongs to every slice of that command.
  const keys = new Set(selected.flatMap(e => [ownerKey(e), ownerKey({ command: e.command })]));
  return orderedExamples.filter(ex => keys.has(ownerKey(ex.owner)));
}

function selectEntries(command: string | undefined, subcommand: string | undefined): HelpEntry[] {
  if (command === undefined) return commandHelp;
  return helpEntries.filter(
    e => e.command === command && (subcommand === undefined || e.subcommand === subcommand)
  );
}

/** An Options block: the rows one mode of a command accepts, under a title naming the mode. */
export interface FlagGroup {
  title: string;
  flags: FlagHelp[];
}

/** The rows `mode` accepts: every flag a row's spec names is one the mode reads. */
function acceptedBy(mode: CommandMode, rows: FlagHelp[]): FlagHelp[] {
  return rows.filter(row => flagsIn(row.spec).every(flag => mode.flags.has(flag)));
}

/**
 * The Options blocks of one command's help, from the entries of its path. With a mode
 * selected, only the rows that mode accepts. Bare, the overview: a command whose operator
 * operation is beside its command mode shows each mode in its own block, titled by the flag
 * that selects it; a command with one mode shows all its rows, including those of the
 * sub-invocations its specs name (`schedule install --interval`).
 */
function flagGroupsFor(
  path: readonly string[],
  entries: HelpEntry[],
  selected: CommandMode | undefined
): FlagGroup[] {
  const rows = selectFlagsFor(entries);
  if (selected !== undefined)
    return [
      { title: 'Options:', flags: acceptedBy(selected, selectFlagsFor(entries, selected.kind)) },
    ];
  // An operation selected by a flag is a mode beside the command's own: by its mode flag
  // alone, or by its selecting input flag or `--data-file`.
  // Every entry of the path runs the same operations, so they are counted once.
  const operations = [...new Set(entries.flatMap(operationsOf))];
  const operationModes = operations.flatMap(name => {
    const { selectedBy, modeFlag }: CliAddress = operatorDeclarations[name].cli;
    const selector =
      modeFlag !== undefined
        ? { flag: modeFlag.flag, title: `Options with --${modeFlag.flag}:` }
        : selectedBy === undefined
          ? undefined
          : {
              flag: kebab(selectedBy),
              title: `Options with --${kebab(selectedBy)} or --data-file:`,
            };
    const mode = selector === undefined ? undefined : modeOf(path, { [selector.flag]: true });
    return mode === undefined || selector === undefined ? [] : [{ title: selector.title, mode }];
  });
  const commandMode = modeOf(path, {});
  if (operationModes.length === 0 || commandMode === undefined)
    return [{ title: 'Options:', flags: rows }];
  return [
    { title: 'Options:', flags: acceptedBy(commandMode, selectFlagsFor(entries, 'command')) },
    ...operationModes.map(({ title, mode }) => ({ title, flags: acceptedBy(mode, rows) })),
  ];
}

/** The help slice argv names, and the mode it selects, if it selects one. */
interface HelpSlice {
  command: string | undefined;
  subcommand: string | undefined;
  selected: CommandMode | undefined;
}

/**
 * The slice CLI positionals and the flags given with them name. A multi-word subcommand such
 * as `cleanup schedule` spans its words; otherwise the second positional is it. A flag beyond
 * the global ones, or a positional beyond the command's words, selects a mode as dispatch
 * selects it (`modeOf`); with neither, the help is the command's overview. So a slice always
 * has entries: an unknown command names the global index; a word that names none of a command's
 * subcommands names its overview and selects no mode; a command with no subcommands reads the
 * word as its positional (`chat <message>`).
 */
function sliceOf(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>
): HelpSlice {
  const [command, ...rest] = positionals;
  const entries = helpEntries.filter(e => e.command === command);
  if (entries.length === 0)
    return { command: undefined, subcommand: undefined, selected: undefined };
  const words = `${rest.join(' ')} `;
  const spanned = entries.find(
    e => e.subcommand?.includes(' ') && words.startsWith(`${e.subcommand} `)
  );
  const word = spanned?.subcommand ?? rest[0];
  const hasSubcommands = entries.some(e => e.subcommand !== undefined);
  if (hasSubcommands && word !== undefined && !entries.some(e => e.subcommand === word))
    return { command, subcommand: undefined, selected: undefined };
  const subcommand = hasSubcommands ? word : undefined;
  const named = 1 + (subcommand?.split(' ').length ?? 0);
  const globals: readonly string[] = GLOBAL_FLAGS;
  const selects =
    positionals.length > named ||
    Object.keys(values).some(flag => values[flag] !== undefined && !globals.includes(flag));
  return { command, subcommand, selected: selects ? modeOf(positionals, values) : undefined };
}

/** Whether `entries` are those of one command, which may have several (`ai tier set|list|unset`). */
function isOneCommand(entries: readonly HelpEntry[]): boolean {
  return new Set(entries.map(ownerKey)).size === 1;
}

/** An entry's description in its command's own help: also what it prints and deletes. */
function fullDescription(entry: HelpEntry): string {
  if (entry.kind !== 'command') return entry.description;
  const { description, prints, deletes } = entry;
  return [
    description,
    `Prints: ${prints}`,
    ...(deletes === undefined ? [] : [`Deletes: ${deletes}`]),
  ].join('\n');
}

function optionGroups(entries: HelpEntry[], { command, selected }: HelpSlice): FlagGroup[] {
  // The global index lists the `orderedFlags` rows; a group of commands, every flag its
  // commands read.
  const [entry] = entries;
  if (command === undefined)
    return [{ title: 'Options:', flags: mergeFlags(orderedFlags, () => false, true) }];
  if (entry === undefined || !isOneCommand(entries))
    return [{ title: 'Options:', flags: groupFlags(entries) }];
  return flagGroupsFor(pathOf(entry), entries, selected);
}

/** The exit codes `path` declares, or those its command declares. */
function commandExits(path: string, command: string): ExitCode[] {
  const declared: Readonly<Record<string, Readonly<Record<string, ExitCode>>>> = COMMAND_EXITS;
  const key = [path, command].find(name => Object.hasOwn(declared, name));
  return key === undefined ? [] : Object.values(declared[key]);
}

/**
 * The exit codes of one command, in order, from the declaration it returns them from: its own,
 * and those of each operation it runs. With a mode selected, only that mode's. None for a group
 * of commands, unless the group's own command declares some, and none for a command that ends
 * only with a plain 0 or 1.
 */
function exitCodesFor(entries: HelpEntry[], { command, selected }: HelpSlice): ExitCode[] {
  const [entry] = entries;
  if (command === undefined || entry === undefined) return [];
  const one = isOneCommand(entries);
  const path = one ? pathOf(entry).join(' ') : command;
  const calls = Object.hasOwn(COMMAND_OPERATIONS, path) ? [COMMAND_OPERATIONS[path]] : [];
  const runs = one ? operationsOf(entry) : [];
  const own = selected?.kind === 'operation' ? [] : commandExits(path, command);
  const operations =
    selected === undefined
      ? [...calls, ...runs]
      : selected.kind === 'command'
        ? calls
        : runs.filter(name => operatorDeclarations[name].cli === selected.cli);
  const results: Partial<Record<OperatorOperationName, Readonly<Record<string, ExitCode>>>> =
    OPERATION_EXITS;
  const declared = [
    ...own,
    ...operations.flatMap(name => [REFUSAL_EXIT, ...Object.values(results[name] ?? {})]),
  ];
  if (declared.length === 0) return [];
  const plain = PLAIN_EXITS.filter(({ code }) => !declared.some(exit => exit.code === code));
  // A command and its operations share the refusal: one row says it once.
  const rows = new Map([...plain, ...declared].map(exit => [`${exit.code} ${exit.means}`, exit]));
  return [...rows.values()].sort((a, b) => a.code - b.code);
}

/** The Options blocks `archon <positionals> --help` prints with these flags, in order. */
export function helpOptionGroups(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): FlagGroup[] {
  const slice = sliceOf(positionals, values);
  return optionGroups(selectEntries(slice.command, slice.subcommand), slice);
}

/** Render help for CLI positionals and the flags given with them (`sliceOf`). */
export function renderHelpFor(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): string {
  const { command, subcommand, selected } = sliceOf(positionals, values);
  return renderHelp(command, subcommand, selected);
}

/**
 * Render the help slice for `command`/`subcommand`. With no arguments the
 * output is the global index. With a (command, subcommand) tuple, only that
 * slice is shown: with a mode selected, only that mode's flags.
 */
export function renderHelp(command?: string, subcommand?: string, selected?: CommandMode): string {
  const entries = selectEntries(command, subcommand);
  const sections: string[] = [];
  sections.push('Archon CLI - Run AI workflows from the command line');
  sections.push('');
  sections.push('Usage:');
  sections.push('  archon <command> [subcommand] [options] [arguments]');
  sections.push('');
  sections.push('Commands:');
  // One command's help also says what it prints and deletes; an index or a group's help does not.
  const describe = isOneCommand(entries)
    ? fullDescription
    : (entry: HelpEntry): string => entry.description;
  sections.push(entries.map(e => formatSpecLine(e.spec, describe(e))).join('\n'));
  const groups = optionGroups(entries, { command, subcommand, selected });
  for (const { title, flags } of groups) {
    if (flags.length === 0) continue;
    sections.push('');
    sections.push(title);
    sections.push(flags.map(f => formatSpecLine(f.spec, f.description)).join('\n'));
  }
  const exits = exitCodesFor(entries, { command, subcommand, selected });
  if (exits.length > 0) {
    sections.push('');
    sections.push('Exit codes:');
    sections.push(exits.map(({ code, means }) => formatSpecLine(String(code), means)).join('\n'));
  }
  // One entry's own help also states the request it reads; a group's help lists many.
  const [only] = entries;
  const request = entries.length === 1 && only?.kind === 'command' ? only.request : undefined;
  if (request) {
    sections.push('');
    sections.push('Request (--data):');
    sections.push(request.type.replace(/^/gm, '  '));
    if (request.notes.length > 0) {
      sections.push('');
      sections.push(request.notes.map(note => `  ${note}`).join('\n'));
    }
  }
  const examples = command === undefined ? orderedExamples : selectExamplesFor(entries);
  const exampleLines = [...(request?.examples ?? []), ...examples.map(ex => ex.text)];
  if (exampleLines.length > 0) {
    sections.push('');
    sections.push('Examples:');
    sections.push(exampleLines.map(text => `  ${text}`).join('\n'));
  }
  return `\n${sections.join('\n')}\n`;
}
