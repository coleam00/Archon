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
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { type CommandMode, modeOf } from './accepted-flags';
import { flagNameOf, inputFlagRows, OPERATION_FLAG_ROWS, orderedFlags } from './help-table/options';
import { stateHelp } from './help-table/state';
import { trackerHelp } from './help-table/tracker';
import type { ExampleHelp, FlagHelp, FlagOwner, HelpEntry, HelpGroup } from './help-table/types';
import { workflowHelp } from './help-table/workflow';
import { worktreeHelp } from './help-table/worktree';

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

/** The CLI addresses of the operator operations an entry's command runs. */
function operationsOf(entry: HelpEntry): CliAddress[] {
  return Object.values(operatorDeclarations)
    .map(({ cli }) => cli)
    .filter(cli => cli.command[0] === entry.command && cli.command[1] === entry.subcommand);
}

function selectFlagsFor(selected: HelpEntry[]): FlagHelp[] {
  const keys = new Set(selected.map(e => ownerKey(e)));
  // Scoped flags come first so they appear at the top of the scoped Options block: an
  // operation's input flags from its declaration, then the entry's own. The flags every
  // operation takes come last, so a global row that also covers the command's other
  // modes is the one shown.
  const rows = [
    ...selected.flatMap(e => [...operationsOf(e).flatMap(inputFlagRows), ...(e.scopedFlags ?? [])]),
    ...orderedFlags.filter(f => f.owners?.some(o => keys.has(ownerKey(o)))),
    ...(selected.some(e => operationsOf(e).length > 0) ? Object.values(OPERATION_FLAG_ROWS) : []),
  ];
  const seen = new Set<string>();
  return rows.filter(f => !seen.has(f.spec) && seen.add(f.spec));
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

/**
 * Render help for CLI positionals and the flags given with them. A multi-word subcommand
 * such as `attention label` spans its words; otherwise the second positional is it. When the
 * flags select an operator operation of that command (`modeOf`, as dispatch decides), the
 * help shows only that operation's flags; otherwise it shows every mode of the command.
 */
export function renderHelpFor(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>> = {}
): string {
  const [command, ...rest] = positionals;
  const words = `${rest.join(' ')} `;
  const spanned = helpEntries.find(
    e =>
      e.command === command && e.subcommand?.includes(' ') && words.startsWith(`${e.subcommand} `)
  );
  const subcommand = spanned?.subcommand ?? rest[0];
  const mode = modeOf(positionals, values);
  const operation =
    mode?.kind === 'operation' && mode.path === `${command} ${subcommand}` ? mode : undefined;
  return renderHelp(command, subcommand, operation);
}

/**
 * Render the help slice for `command`/`subcommand`. With no arguments the
 * output is the global index. With a (command, subcommand) tuple, only that
 * slice is shown, and with the operation that runs it, only that operation's flags.
 */
export function renderHelp(
  command?: string,
  subcommand?: string,
  operation?: Extract<CommandMode, { kind: 'operation' }>
): string {
  const entries = selectEntries(command, subcommand);
  const sections: string[] = [];
  sections.push('Archon CLI - Run AI workflows from the command line');
  sections.push('');
  sections.push('Usage:');
  sections.push('  archon <command> [subcommand] [options] [arguments]');
  sections.push('');
  sections.push('Commands:');
  sections.push(entries.map(e => formatSpecLine(e.spec, e.description)).join('\n'));
  const flags =
    command === undefined
      ? orderedFlags
      : selectFlagsFor(entries).filter(
          f =>
            operation === undefined ||
            (f.spec.startsWith('--') && operation.flags.has(flagNameOf(f.spec)))
        );
  if (flags.length > 0) {
    sections.push('');
    sections.push('Options:');
    sections.push(flags.map(f => formatSpecLine(f.spec, f.description)).join('\n'));
  }
  // One entry's own help also states the request it reads; a group's help lists many.
  const request = entries.length === 1 ? entries[0]?.request : undefined;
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
