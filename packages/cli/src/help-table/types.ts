/** The shapes of the help tables `help.ts` renders. */
import type { OperatorOperationName } from '@archon/core/operations/operator-declarations';

export interface FlagOwner {
  command: string;
  subcommand?: string;
}

export interface FlagHelp {
  spec: string;
  description: string;
  // Each (command, subcommand?) tuple this description is about, which a group's help and
  // the global index print before it. Scoped-only flags omit owners because their enclosing
  // entry owns them; empty means "global".
  owners?: FlagOwner[];
}

/** One input of an operator operation. */
export interface OperationInput {
  operation: OperatorOperationName;
  key: string;
}

/**
 * The row of an operation's input flag. Its text is the input's description on the operation's
 * schema, which only a module too heavy for startup reads, then `note`, what holds on the CLI
 * alone. `help.ts` makes a `FlagHelp` of it when it renders.
 */
export interface InputFlagHelp {
  spec: string;
  input: OperationInput;
  note?: string;
  owners?: FlagOwner[];
}

/** A row of an Options block before its text is read. */
export type OptionRow = FlagHelp | InputFlagHelp;

export interface ExampleHelp {
  text: string;
  // The (command, subcommand?) tuple this example belongs to. An example
  // appears in `archon --help` iff its owner is selected.
  owner: FlagOwner;
}

interface HelpEntryText {
  command: string;
  subcommand?: string;
  spec: string;
  // Use `\n` to force a continuation line; each continuation aligns to
  // column 29. The renderer wraps to the next line when the spec itself
  // overflows the description column (spec.length > 35).
  description: string;
}

/** An operator operation's command, built from its declaration (`operationEntry`). */
export interface OperationHelp extends HelpEntryText {
  kind: 'operation';
}

/** The entry that names a command's subcommands (`groupEntry`), whose own entries own the flags. */
export interface GroupHelp extends HelpEntryText {
  kind: 'group';
}

/** A command outside the operator table. */
export interface CommandHelp extends HelpEntryText {
  kind: 'command';
  /** What it prints, shown in its own help only. */
  prints: string;
  /** What it deletes or replaces, shown in its own help only; absent when it does neither. */
  deletes?: string;
  // Flags shown only in the matching command or subcommand Options block.
  scopedFlags?: readonly OptionRow[];
  // The structured request this entry reads, shown only when it is the one entry selected.
  request?: HelpRequest;
}

export type HelpEntry = OperationHelp | GroupHelp | CommandHelp;

/** A request type, notes on its fields and its template invocations, shown in its own help. */
export interface HelpRequest {
  type: string;
  /** `path: description` for each field whose schema describes it or that may be empty. */
  notes: string[];
  /** The template invocations `exampleTemplates` gives for the request. */
  examples: string[];
}

/** One command group's rows: those the global index lists, and those only its scoped help shows. */
export interface HelpGroup {
  entries: HelpEntry[];
  scopedOnly?: HelpEntry[];
}
