import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { CliAddress, CliFlagKind, CliInputFlag } from '@archon/core/operations/operation';
import {
  operatorDeclarations,
  type OperatorOperationName,
} from '@archon/core/operations/operator-declarations';
import { COMMAND_FLAGS } from '../accepted-flags';
import {
  inputFlagSpec,
  isRepeatable,
  OPERATION_FLAG_VALUES,
  type OPERATION_FLAGS,
  operationSpec,
} from '../routes/operator-operations';
import type { FlagHelp, FlagOwner, GroupHelp, HelpEntry, OperationHelp, OptionRow } from './types';

/**
 * The commands that read `flag` themselves, as help owners, from the flag declaration. An
 * operator operation accepts the chat project scope only to refuse it, so its help does not
 * offer it.
 */
function ownersAccepting(flag: string): FlagOwner[] {
  return Object.entries(COMMAND_FLAGS)
    .filter(([, flags]) => (flags as readonly string[]).includes(flag))
    .map(([path]) => {
      // The help entry `workflow event` covers `workflow event emit`.
      const [command = '', subcommand] = path.split(' ');
      return { command, subcommand };
    });
}

/** The help rows of the flags every operator operation takes besides its input flags. */
export const OPERATION_FLAG_ROWS: Readonly<Record<(typeof OPERATION_FLAGS)[number], FlagHelp>> = {
  'data-file': {
    spec: `--data-file ${OPERATION_FLAG_VALUES['data-file']}`,
    description:
      'In place of the input flags: the input as JSON, from a file or stdin, so its text\nneeds no shell quoting. Its keys are the camelCase input names; an input flag\nis its key in kebab case unless spelled otherwise (--input fills inputs)',
  },
  as: {
    spec: `--as ${OPERATION_FLAG_VALUES.as}`,
    description:
      'The name the operator acting declares for itself, recorded as said (never checked)',
  },
};

/**
 * The rows the global index shows, in its order; owners select the rows of a command's own help.
 * A flag its commands describe differently has a row for each description, and no description
 * names its command: the owners do.
 */
export const orderedFlags: FlagHelp[] = [
  {
    spec: `--${CHAT_PROJECT_ID_ARG} <id>`,
    description: 'Confine the command to one registered project, by id, as chat does',
    owners: ownersAccepting(CHAT_PROJECT_ID_ARG),
  },
  {
    spec: '--cwd <path>',
    description:
      'The directory to work in (default: the current directory). A relative path in a flag\nor an argument is read from it',
    owners: [],
  },
  {
    spec: '--base-branch <name>',
    description:
      "The branch the project's worktrees start from; omit at registration to follow the remote\ndefault. It must exist on the selected remote, or as a local branch when the\nrepository has no remote. Use --base for a run's override.",
    owners: [
      { command: 'project', subcommand: 'add' },
      { command: 'project', subcommand: 'set' },
    ],
  },
  {
    spec: '--folder',
    description: 'Register the directory --path names, with or without git, as a folder project',
    owners: [{ command: 'project', subcommand: 'add' }],
  },
  {
    spec: '--input <name>=<value>',
    description: 'Supply a declared workflow input; repeat per input',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--input-file <name>=<path>',
    description: "Supply a declared workflow input from a file's contents; repeat per input",
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--model <name>=<spec>',
    description: 'Rebind small/medium/large or @alias for one run; repeat per binding',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--config <path>',
    description: 'Load a sparse YAML config layer for the dry run',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--stubs <path>',
    description:
      'YAML node-output map for the dry run; a relative path is read from the checkout root',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--stubs-init <path>',
    description:
      'Write a dry-run stub scaffold and exit; omits child workflows.\nA relative path is read from the checkout root.\n' +
      'Reached child workflows need authored stubs unless fan-out items resolve to [].',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--default-stubs',
    description:
      'Fill missing reached AI, bash, and script nodes with validated placeholders during the dry run.\n' +
      'With --exec-code, unstubbed bash/script nodes execute locally instead. Explicit stubs suppress bodies, not probes.\n' +
      'Reached child workflows need authored stubs unless fan-out items resolve to [].',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--exec-code',
    description:
      'Execute trusted unstubbed bash/script bodies and loop until_bash probes locally during the dry run, even with --default-stubs.\n' +
      'Explicit stubs suppress bodies, not probes; default is no code execution.',
    owners: [{ command: 'workflow', subcommand: 'dry-run' }],
  },
  {
    spec: '--providers <ids>',
    description: 'Add comma-separated maintained providers, skipping the setup provider question',
    owners: [{ command: 'setup' }],
  },
  {
    spec: '--spawn',
    description: 'Open the setup wizard in a new terminal window',
    owners: [{ command: 'setup' }],
  },
  {
    spec: '--quiet, -q',
    description: 'Log warnings and errors only (the default except for serve)',
    owners: [],
  },
  {
    spec: '--verbose, -v',
    description: 'Show debug-level logs (on stderr; on stdout for serve)',
    owners: [],
  },
  {
    spec: '--json',
    description:
      'Print JSON, on a command whose usage shows [--json]; any other command refuses it',
    owners: [],
  },
  // The same row every operator operation that takes --as shows in its own help.
  { ...OPERATION_FLAG_ROWS.as, owners: [{ command: 'workflow', subcommand: 'answer' }] },
  {
    spec: '--lost',
    description:
      'Only active runs reported unreachable: their recorded owner on this host does not answer',
    owners: [{ command: 'workflow', subcommand: 'status' }],
  },
  {
    spec: '--all',
    description: 'All projects, not only the current one',
    owners: [{ command: 'workflow', subcommand: 'status' }],
  },
  {
    spec: '--item <key>',
    description: 'The item to wait on: its live runs, and its starts still waiting to run',
    owners: [{ command: 'workflow', subcommand: 'wait' }],
  },
  {
    spec: '--item <key>',
    description: 'The item the start belongs to',
    owners: [{ command: 'trigger', subcommand: 'fire' }],
  },
  {
    spec: '--no-item',
    description: "Start the run on no item instead of inheriting the firing run's item",
    owners: [{ command: 'trigger', subcommand: 'fire' }],
  },
  {
    spec: '--priority',
    description: "Give the start's item priority once, when the fire is accepted",
    owners: [{ command: 'trigger', subcommand: 'fire' }],
  },
  {
    spec: '--limit <n>',
    description: 'Items a page (default 20, at most 100)',
    owners: [{ command: 'workflow', subcommand: 'items' }],
  },
  {
    spec: '--timeout <seconds>',
    description: 'Give up after N seconds (default: wait indefinitely)',
    owners: [{ command: 'workflow', subcommand: 'wait' }],
  },
  {
    spec: '--follow',
    description: 'Stream appended rows until the run ends',
    owners: [{ command: 'workflow', subcommand: 'logs' }],
  },
  {
    spec: '--format <jsonl|text>',
    description:
      'jsonl (default) prints the exact transcript;\ntext renders it as progress lines for a human',
    owners: [{ command: 'workflow', subcommand: 'logs' }],
  },
  {
    spec: '--port <port>',
    description: 'Override the server port (default: 3090)',
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--download-only',
    description: 'Download server and web UI without starting the server',
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--no-wake',
    description: 'Continue no paused runs and record no waker pass; another waker continues them',
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--force',
    description: 'Overwrite existing values instead of merging',
    owners: [{ command: 'setup' }],
  },
];

/** What the kind of an input's flag means to whoever types it, beside being repeatable. */
const KIND_NOTES: Partial<Record<CliFlagKind, string>> = {
  document: 'Read from a YAML or JSON file',
  path: 'On the CLI, a relative path is read from the working directory',
};

/** What help adds to the schema's text of an input: what its flag's kind means, then `onCli`. */
function noteOf(input: CliInputFlag): string | undefined {
  const notes = [isRepeatable(input) ? 'Repeatable' : KIND_NOTES[input.kind], input.onCli];
  return notes.filter(note => note !== undefined).join('. ') || undefined;
}

/**
 * The help rows of an operator operation's mode flag, input flags (a pairs flag's `files` flag
 * after it) and switches, from its declaration, so a flag an operation gains is in its help
 * with no second edit. An input's row names the input whose schema gives its text. The input its
 * word gives is in its usage line.
 */
export function inputFlagRows(operation: OperatorOperationName): OptionRow[] {
  const cli: CliAddress = operatorDeclarations[operation].cli;
  const mode =
    cli.modeFlag === undefined
      ? []
      : [{ spec: `--${cli.modeFlag.flag}`, description: cli.modeFlag.description }];
  const inputs = Object.entries(cli.input).flatMap(([key, input]): OptionRow[] => {
    if (input === undefined || key === cli.word) return [];
    const files =
      input.files !== undefined
        ? [
            {
              spec: `--${input.files.flag} ${input.files.value}`,
              description: input.files.description,
            },
          ]
        : [];
    const row = { spec: inputFlagSpec(key, input), input: { operation, key }, note: noteOf(input) };
    return [row, ...files];
  });
  const switches = Object.entries(cli.switches ?? {}).map(([flag, description]) => ({
    spec: `--${flag}`,
    description,
  }));
  return [...mode, ...inputs, ...switches];
}

/**
 * The help entry of an operator operation's command, whose command, subcommand and spec come
 * from its declaration (`operationSpec`); only the description is written here.
 */
export function operationEntry(name: OperatorOperationName, description: string): OperationHelp {
  const { cli } = operatorDeclarations[name];
  const [command, ...rest] = cli.command;
  return {
    kind: 'operation',
    command,
    subcommand: rest.join(' '),
    spec: operationSpec(cli),
    description,
  };
}

/** The entry of a command that only has subcommands, whose usage names those of `subcommands`. */
export function groupEntry(
  command: string,
  description: string,
  subcommands: readonly HelpEntry[]
): GroupHelp {
  const words = new Set(subcommands.flatMap(({ subcommand }) => subcommand?.split(' ')[0] ?? []));
  return { kind: 'group', command, spec: `${command} <${[...words].join('|')}>`, description };
}

/**
 * Every whole `--name` token a help spec shows, such as `from` and `from-branch` in
 * `--from, --from-branch <name>`, or `ref` in `--ref <ref>`.
 */
export function flagsIn(spec: string): string[] {
  return (
    spec
      .split(/\s+/)
      .flatMap(token => token.replace(/[[\]()]|,$/g, '').split('|'))
      .filter(piece => piece.startsWith('--'))
      .map(piece => piece.slice(2).split('=')[0] ?? '')
      // `--` alone separates positionals; `--version` is answered before the parse.
      .filter(name => name !== '' && name !== 'version')
  );
}

/** The name a flag's spec declares: `--quiet, -q` is `quiet`. */
export function flagNameOf(spec: string): string {
  return spec.slice(2).split(/[ ,<]/)[0] ?? spec;
}
