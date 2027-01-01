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
import {
  COMMAND_OPERATIONS,
  type CommandMode,
  commandModesOf,
  flagModesOf,
  modeOf,
  openToDryRun,
  openToMember,
} from './accepted-flags';
import type { CallerRefusal } from './help-table/command-refusals';
import { operationFlags, takesDataFile } from './routes/operator-operations';
import { kebab } from '@archon/core/operations/operation-names';
import { SHARED_FLAGS } from './args';
import { flagsIn, inputFlagRows, OPERATION_FLAG_ROWS, orderedFlags } from './help-table/options';
import { stateHelp } from './help-table/state';
import { trackerHelp } from './help-table/tracker';
import type {
  ExampleHelp,
  FlagHelp,
  FlagOwner,
  HelpEntry,
  HelpGroup,
  OperationInput,
  OptionRow,
} from './help-table/types';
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
// How wide the text of an input row is before it wraps to a continuation line. Other rows break
// their lines by hand.
const INPUT_TEXT_WIDTH = 90;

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

/** `text` broken between words into lines of at most `INPUT_TEXT_WIDTH`. */
function wrapped(text: string): string {
  const lines: string[] = [];
  for (const word of text.split(' ')) {
    const line = lines.at(-1);
    if (line === undefined || line.length + 1 + word.length > INPUT_TEXT_WIDTH) lines.push(word);
    else lines[lines.length - 1] = `${line} ${word}`;
  }
  return lines.join('\n');
}

/**
 * `row` with its text: an input's is what its operation's schema says of it, then the row's note.
 * Without `inputText` such a row throws rather than print a flag that says nothing.
 */
function withText(row: OptionRow, inputText: HelpFacts['input']): FlagHelp {
  if (!('input' in row)) return row;
  const { spec, input, note, owners } = row;
  if (inputText === undefined)
    throw new Error(
      `The help of ${spec} needs the description of ${input.operation}.${input.key}.`
    );
  const description = [inputText(input), ...(note === undefined ? [] : [note])].join('. ');
  return { spec, description: wrapped(description), owners };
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
 * operation's block, its own input flags, those of the command's other operations, then the
 * entry's own; for the command's own block, the entry's own first. The flags every operation
 * takes come last, so a global row that also covers the command's other modes is the one shown.
 * A row whose flags an earlier row already shows is dropped, so a flag both modes take
 * (`workflow run --branch`) reads in each block as that mode describes it.
 */
function selectFlagsFor(selected: HelpEntry[], own?: CommandMode): OptionRow[] {
  const keys = new Set(selected.map(e => ownerKey(e)));
  const isOwn = (name: OperatorOperationName): boolean =>
    own?.kind === 'operation' && operatorDeclarations[name].cli === own.cli;
  const names = selected.flatMap(operationsOf);
  const operationRows = [...names.filter(isOwn), ...names.filter(name => !isOwn(name))].flatMap(
    inputFlagRows
  );
  const commandRows = [
    ...selected.flatMap(e => (e.kind === 'command' ? (e.scopedFlags ?? []) : [])),
    ...orderedFlags.filter(f => f.owners?.some(o => keys.has(ownerKey(o)))),
  ];
  const rows = [
    ...(own?.kind === 'command'
      ? [...commandRows, ...operationRows]
      : [...operationRows, ...commandRows]),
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
function groupFlags(entries: readonly HelpEntry[], inputText: HelpFacts['input']): FlagHelp[] {
  const commands = new Map<string, HelpEntry[]>();
  for (const entry of entries) {
    if (entry.kind === 'group') continue;
    commands.set(ownerKey(entry), [...(commands.get(ownerKey(entry)) ?? []), entry]);
  }
  const rows = [...commands.values()].flatMap(own => {
    const [owner] = own;
    if (owner === undefined) return [];
    const shown = flagGroupsFor(pathOf(owner), own, undefined).flatMap(({ flags }) =>
      flags.map(row => ({ ...withText(row, inputText), owners: [owner] }))
    );
    // Two modes of a command that describe a flag alike are one account of it.
    return [...new Map(shown.map(row => [`${row.spec}\n${row.description}`, row])).values()];
  });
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
export interface FlagGroup<Row extends OptionRow = FlagHelp> {
  title: string;
  flags: Row[];
}

/**
 * The flag that selects an operation where its command has other modes, and how help names the
 * mode: its mode flag alone, or its selecting input flag, or `--data-file` where that selects it
 * too (`takesDataFile`). Undefined for an
 * operation its command runs without one.
 */
function selectorOf(name: OperatorOperationName): { flag: string; mode: string } | undefined {
  const cli: CliAddress = operatorDeclarations[name].cli;
  const { selectedBy, modeFlag } = cli;
  if (modeFlag !== undefined) return { flag: modeFlag.flag, mode: `with --${modeFlag.flag}` };
  if (selectedBy === undefined) return undefined;
  const flag = kebab(selectedBy);
  return { flag, mode: `with --${flag}${takesDataFile(cli) ? ' or --data-file' : ''}` };
}

/** The rows `mode` accepts: every flag a row's spec names is one the mode reads. */
function acceptedBy(mode: CommandMode, rows: OptionRow[]): OptionRow[] {
  return rows.filter(row => flagsIn(row.spec).every(flag => mode.flags.has(flag)));
}

/**
 * The command modes of `path` that a flag selects and `rows` describe, whose flag the bare
 * command does not read, so that help shows each as a mode beside it (`workflow runs --item`).
 */
function flagModesShown(
  path: readonly string[],
  rows: OptionRow[]
): { title: string; mode: CommandMode }[] {
  const bareMode = modeOf(path, {});
  return flagModesOf(path.join(' ')).flatMap(flag => {
    const mode = bareMode?.flags.has(flag) ? undefined : modeOf(path, { [flag]: true });
    return mode === undefined || acceptedBy(mode, rows).length === 0
      ? []
      : [{ title: `Options with --${flag}:`, mode }];
  });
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
): FlagGroup<OptionRow>[] {
  const rowsOf = (mode: CommandMode): OptionRow[] =>
    acceptedBy(mode, selectFlagsFor(entries, mode));
  if (selected !== undefined) return [{ title: 'Options:', flags: rowsOf(selected) }];
  const rows = selectFlagsFor(entries);
  // An operation selected by a flag is a mode beside the command's own.
  // Every entry of the path runs the same operations, so they are counted once.
  const operations = [...new Set(entries.flatMap(operationsOf))];
  const operationModes = operations.flatMap(name => {
    const selector = selectorOf(name);
    const mode = selector === undefined ? undefined : modeOf(path, { [selector.flag]: true });
    return mode === undefined || selector === undefined
      ? []
      : [{ title: `Options ${selector.mode}:`, mode }];
  });
  const bareMode = modeOf(path, {});
  const modes = [...operationModes, ...flagModesShown(path, rows)];
  if (modes.length === 0 || bareMode === undefined) return [{ title: 'Options:', flags: rows }];
  return [
    { title: 'Options:', flags: rowsOf(bareMode) },
    ...modes.map(({ title, mode }) => ({ title, flags: rowsOf(mode) })),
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
 * the shared ones (`SHARED_FLAGS`), or a positional beyond the command's words, selects a mode as dispatch
 * selects it (`modeOf`); with neither, the help is the command's overview. Unknown words are
 * refused before help (`rejectWords`), so a slice always has entries: a word that groups
 * subcommands without an entry of its own (`event source`) names its command's overview and
 * selects no mode; the removed `continue`, which has no entry, names the global index; a command
 * with no subcommands reads the word as its positional (`chat <message>`).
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
  const shared: readonly string[] = SHARED_FLAGS;
  const selects =
    positionals.length > named ||
    Object.keys(values).some(flag => values[flag] !== undefined && !shared.includes(flag));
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

function optionGroups(
  entries: HelpEntry[],
  { command, selected }: HelpSlice,
  inputText: HelpFacts['input']
): FlagGroup[] {
  // The global index lists the `orderedFlags` rows; a group of commands, every flag its
  // commands read.
  const [entry] = entries;
  if (command === undefined)
    return [{ title: 'Options:', flags: mergeFlags(orderedFlags, () => false, true) }];
  if (entry === undefined || !isOneCommand(entries))
    return [{ title: 'Options:', flags: groupFlags(entries, inputText) }];
  return flagGroupsFor(pathOf(entry), entries, selected).map(({ title, flags }) => ({
    title,
    flags: flags.map(row => withText(row, inputText)),
  }));
}

/** An operation a help slice is about, and the mode that runs it where the slice shows several. */
export interface HelpOperation {
  name: OperatorOperationName;
  /** Such as `with --merged`; undefined when nothing else in the slice could be meant. */
  mode: string | undefined;
}

/**
 * The operations the help of one command is about: the one it calls, and those it runs. With a
 * mode selected, only that mode's. None for a group of commands or the global index.
 */
function operationsFor(
  entries: readonly HelpEntry[],
  { command, selected }: HelpSlice
): HelpOperation[] {
  const [entry] = entries;
  if (command === undefined || entry === undefined || !isOneCommand(entries)) return [];
  const path = pathOf(entry).join(' ');
  const only = (name: OperatorOperationName): HelpOperation => ({ name, mode: undefined });
  const calls = Object.hasOwn(COMMAND_OPERATIONS, path) ? [only(COMMAND_OPERATIONS[path])] : [];
  const runs = operationsOf(entry);
  if (selected?.kind === 'command') return calls;
  if (selected !== undefined)
    return runs.filter(name => operatorDeclarations[name].cli === selected.cli).map(only);
  const flags = runs.flatMap(name => selectorOf(name)?.flag ?? []).map(flag => `--${flag}`);
  const byDefault = flags.length === 0 ? undefined : `without ${flags.join(' or ')}`;
  return [...calls, ...runs.map(name => ({ name, mode: selectorOf(name)?.mode ?? byDefault }))];
}

/** A command whose help says how it refuses: its path, and its refusals by who calls it. */
export interface HelpCommand {
  path: string;
  byCaller: CallerRefusal['code'][];
}

/**
 * The command mode the help of one command is about, when it can refuse. None for a group of
 * commands or the index, and none where only operator operations are shown, whose refusals the
 * operator table gives.
 */
function commandFor(
  entries: readonly HelpEntry[],
  { command, selected }: HelpSlice
): HelpCommand | undefined {
  const [entry] = entries;
  if (command === undefined || entry === undefined || !isOneCommand(entries)) return undefined;
  const path = pathOf(entry).join(' ');
  const modes =
    selected === undefined
      ? [
          ...commandModesOf(path),
          ...flagModesShown(pathOf(entry), selectFlagsFor([...entries])).map(({ mode }) => mode),
        ]
      : [selected];
  if (!modes.some(({ kind }) => kind === 'command')) return undefined;
  const byCaller: HelpCommand['byCaller'] = [
    ...(modes.every(openToMember) ? [] : (['not_permitted'] as const)),
    ...(modes.every(openToDryRun) ? [] : (['dry_run'] as const)),
  ];
  return byCaller.length > 0 || commandExits(path, command).includes(REFUSAL_EXIT)
    ? { path, byCaller }
    : undefined;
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
function exitCodesFor(entries: HelpEntry[], slice: HelpSlice): ExitCode[] {
  const { command, selected } = slice;
  const [entry] = entries;
  if (command === undefined || entry === undefined) return [];
  const path = isOneCommand(entries) ? pathOf(entry).join(' ') : command;
  const own = selected?.kind === 'operation' ? [] : commandExits(path, command);
  const results: Partial<Record<OperatorOperationName, Readonly<Record<string, ExitCode>>>> =
    OPERATION_EXITS;
  const listed = [
    ...own,
    ...operationsFor(entries, slice).flatMap(({ name }) => [
      REFUSAL_EXIT,
      ...Object.values(results[name] ?? {}),
    ]),
  ];
  // Any command can refuse by who calls it. One with a 2 of its own keeps only that row.
  const refuses =
    commandFor(entries, slice) !== undefined &&
    !listed.some(({ code }) => code === REFUSAL_EXIT.code);
  const declared = refuses ? [...listed, REFUSAL_EXIT] : listed;
  if (declared.length === 0) return [];
  const plain = PLAIN_EXITS.filter(({ code }) => !declared.some(exit => exit.code === code));
  // A command and its operations share the refusal: one row says it once.
  const rows = new Map([...plain, ...declared].map(exit => [`${exit.code} ${exit.means}`, exit]));
  return [...rows.values()].sort((a, b) => a.code - b.code);
}

/** The Options blocks `archon <positionals> --help` prints with these flags, in order. */
export function helpOptionGroups(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {},
  facts: Pick<HelpFacts, 'input'> = {}
): FlagGroup[] {
  const slice = sliceOf(positionals, values);
  return optionGroups(selectEntries(slice.command, slice.subcommand), slice, facts.input);
}

/** The operations the help `renderHelpFor` prints is about: none for the index or a group. */
export function helpOperations(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): HelpOperation[] {
  const slice = sliceOf(positionals, values);
  return operationsFor(selectEntries(slice.command, slice.subcommand), slice);
}

/** The command `renderHelpFor` prints the refusals of (`commandFor`). */
export function helpCommand(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): HelpCommand | undefined {
  const slice = sliceOf(positionals, values);
  return commandFor(selectEntries(slice.command, slice.subcommand), slice);
}

/** A titled block of help. */
export interface HelpSection {
  title: string;
  lines: string[];
}

/**
 * What help says from modules too heavy for startup: of an operation
 * (`help-table/operation-facts`), and of a command's refusals (`help-table/command-refusals`).
 * This module only takes the functions. Help leaves out the sections of one it is not given,
 * except `input`: what shows an operation's input flag throws without it.
 */
export interface HelpFacts {
  input?: (input: OperationInput) => string;
  operation?: (operation: HelpOperation) => HelpSection[];
  command?: (command: HelpCommand) => HelpSection[];
}

/** Render help for CLI positionals and the flags given with them (`sliceOf`). */
export function renderHelpFor(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {},
  facts: HelpFacts = {}
): string {
  const { command, subcommand, selected } = sliceOf(positionals, values);
  return renderHelp(command, subcommand, selected, facts);
}

/**
 * The usage of the command outside the operator table that this argv runs: the line and the
 * option rows its `--help` shows, those of the mode the flags select.
 */
export function usageFor(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {},
  facts: Pick<HelpFacts, 'input'> = {}
): string {
  const { command, subcommand } = sliceOf(positionals, values);
  const mode = modeOf(positionals, values);
  const entries = selectEntries(command, subcommand).filter(({ kind }) => kind === 'command');
  // Entries of one command name their own words in their lines (`ai tier set|list|unset`).
  const entry =
    entries.length === 1
      ? entries[0]
      : entries.find(({ spec }) => `${spec} `.startsWith(`${mode?.path ?? ''} `));
  if (mode === undefined || entry === undefined)
    throw new Error(`No help entry gives the usage of 'archon ${positionals.join(' ')}'.`);
  const rows = flagGroupsFor(pathOf(entry), [entry], mode).flatMap(({ title, flags }) =>
    flags.length === 0
      ? []
      : [
          title,
          ...flags
            .map(row => withText(row, facts.input))
            .map(f => formatSpecLine(f.spec, f.description)),
        ]
  );
  return [`Usage: archon ${entry.spec}`, ...rows].join('\n');
}

/**
 * Render the help slice for `command`/`subcommand`. With no arguments the
 * output is the global index. With a (command, subcommand) tuple, only that
 * slice is shown: with a mode selected, only that mode's flags. `facts` adds the
 * sections of the command, and of each operation, one command's help is about.
 */
export function renderHelp(
  command?: string,
  subcommand?: string,
  selected?: CommandMode,
  facts: HelpFacts = {}
): string {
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
  const add = ({ title, lines }: HelpSection): void => {
    if (lines.length > 0) sections.push('', title, lines.join('\n'));
  };
  const slice = { command, subcommand, selected };
  for (const { title, flags } of optionGroups(entries, slice, facts.input))
    add({ title, lines: flags.map(f => formatSpecLine(f.spec, f.description)) });
  const exits = exitCodesFor(entries, slice);
  add({
    title: 'Exit codes:',
    lines: exits.map(({ code, means }) => formatSpecLine(String(code), means)),
  });
  const refusing = commandFor(entries, slice);
  if (refusing !== undefined) facts.command?.(refusing).forEach(add);
  for (const operation of operationsFor(entries, slice)) facts.operation?.(operation).forEach(add);
  // One entry's own help also states the request it reads; a group's help lists many.
  const [only] = entries;
  const request = entries.length === 1 && only?.kind === 'command' ? only.request : undefined;
  if (request) {
    add({ title: 'Request (--data):', lines: [request.type.replace(/^/gm, '  ')] });
    if (request.notes.length > 0)
      sections.push('', request.notes.map(note => `  ${note}`).join('\n'));
  }
  const examples = command === undefined ? orderedExamples : selectExamplesFor(entries);
  const exampleLines = [...(request?.examples ?? []), ...examples.map(ex => ex.text)];
  add({ title: 'Examples:', lines: exampleLines.map(text => `  ${text}`) });
  return `\n${sections.join('\n')}\n`;
}
