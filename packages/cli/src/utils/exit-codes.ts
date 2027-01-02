/**
 * Every exit code `archon` ends with, and what it means: the one declaration a command returns
 * its code from and `--help` prints. Dispatch accepts only a `CliExit`, so a command that ends
 * with a code its declaration lacks fails the type check. Where one belongs to a subcommand or a
 * flag, its meaning says so: help prints every code of the command. Plain data: help and startup
 * load it.
 */
import type { OperatorOperationName } from '@archon/core/operations/operator-declarations';

/** Success, and a failure or a wrong use: what any command ends with, declared or not. */
export type PlainExit = 0 | 1;

export interface ExitCode {
  code: number;
  /** What the code tells a script, as help prints it. */
  means: string;
}

type Exits = Readonly<Record<string, ExitCode>>;

/** What 0 and 1 mean where a command or operation declares nothing closer. */
export const PLAIN_EXITS = [
  { code: 0, means: 'Done' },
  { code: 1, means: 'Failed, or used wrongly' },
] as const satisfies readonly ExitCode[];

/**
 * The refusal of any command: the call was well formed, and Archon looked and decided no. The
 * JSON `refusal.code` says which refusal; scripts branch on it, never on the message. An operator
 * operation declares its codes in its own table, any other command in
 * `help-table/command-refusals.ts`, which must have an entry for each command that lists this.
 */
export const REFUSAL_EXIT = {
  code: 2,
  means: 'Refused; with --json it prints\n{ ok: false, refusal: { code, message } }',
} as const satisfies ExitCode;

/** Both file cleanups of `workflow cleanup` end with it. */
const UNCHECKED_EXIT = {
  code: 1,
  means: 'Failed or used wrongly, or with --orphans or --retention: a path could not be\nchecked',
} as const satisfies ExitCode;

/**
 * The codes an operator operation's result gives, beside the refusal every operation has.
 * `runStart` lists the refusal too: its follow can end with it after the operation succeeded.
 */
export const OPERATION_EXITS = {
  attentionFeed: {
    deadline: { code: 3, means: 'With --wait: --timeout passed before anything changed' },
  },
  runStart: {
    done: {
      code: 0,
      means:
        'The run completed, was ended by its own cancel: node, or waits for an operator;\n' +
        'with --json or --no-follow: the start was admitted or queued',
    },
    failed: {
      code: 1,
      means:
        'The run failed, was cancelled or lost its process, or the command failed or was used\n' +
        'wrongly',
    },
    refused: REFUSAL_EXIT,
    interrupted: { code: 130, means: 'Ctrl-C stopped following; the start or its run goes on' },
  },
  startWithdraw: {
    sourceLeft: {
      code: 1,
      means: 'Failed or used wrongly, or withdrawn with its captured source left on disk',
    },
  },
  startRetry: {
    messagesLeft: {
      code: 1,
      means: 'Failed or used wrongly, or with --same-fault: a message did not start',
    },
  },
  runRemoveOrphanFiles: { unchecked: UNCHECKED_EXIT },
  runRetireFiles: { unchecked: UNCHECKED_EXIT },
  installHealth: {
    unhealthy: {
      code: 1,
      means: 'A check failed, or the command failed or was used wrongly',
    },
  },
  workflowValidate: {
    errors: {
      code: 1,
      means: 'A workflow has an error, or the command failed or was used wrongly',
    },
  },
} as const satisfies Partial<Record<OperatorOperationName, Exits>>;

/** The codes a command of its own ends with, by path. A command's key covers its subcommands. */
export const COMMAND_EXITS = {
  chat: {
    unknownProject: { code: 2, means: '--project names no one project; nothing was sent' },
    interrupted: OPERATION_EXITS.runStart.interrupted,
  },
  forge: {
    unrecorded: {
      code: 2,
      means:
        'In a run: the operation returned an answer, but it could not be recorded on the\n' +
        'run (metadata and check record nothing)',
    },
  },
  'home backup-schedule': { refused: REFUSAL_EXIT },
  'isolation cleanup schedule': { refused: REFUSAL_EXIT },
  'event add': { refused: REFUSAL_EXIT },
  'event move': { refused: REFUSAL_EXIT },
  'event remove': { refused: REFUSAL_EXIT },
  'event set': { refused: REFUSAL_EXIT },
  'event source add': { refused: REFUSAL_EXIT },
  'event source remove': { refused: REFUSAL_EXIT },
  'event source set': { refused: REFUSAL_EXIT },
  metrics: {
    refused: REFUSAL_EXIT,
    recordsRefused: { code: 4, means: 'The report was printed, but some records were refused' },
  },
  'pack bindings': { refused: REFUSAL_EXIT },
  'pack graph': { refused: REFUSAL_EXIT },
  'project config': { refused: REFUSAL_EXIT },
  'start inspect': { refused: REFUSAL_EXIT },
  state: {
    failed: {
      code: 1,
      means: 'Failed, or used wrongly; put: also a document that is not valid JSON',
    },
    noneClaimed: { code: 2, means: 'claim: no document could be claimed' },
    conflict: {
      code: 3,
      means:
        'put, patch, delete: nothing written, because the revision moved, another run holds\n' +
        'the lease, or --held was given without holding it',
    },
    invalid: {
      code: 4,
      means:
        'put: the document is null or too large; patch: the patch is invalid or its result too\n' +
        'large; get --raw: the value is not text',
    },
    storeMismatch: {
      code: 5,
      means: 'In a run: this CLI opened a different store than the one the run is in',
    },
  },
  'trigger fire': { refused: REFUSAL_EXIT },
  'trigger remove': { refused: REFUSAL_EXIT },
  'trigger schedule': { refused: REFUSAL_EXIT },
  'trigger set': { refused: REFUSAL_EXIT },
  'validate workflows': { refused: REFUSAL_EXIT },
  'workflow artifacts': { refused: REFUSAL_EXIT },
  'workflow attention': {
    refused: REFUSAL_EXIT,
    unreadableCursor: {
      code: 4,
      means: 'With --watch: the --after cursor cannot be read; start again without --after',
    },
  },
  'workflow dry-run': { refused: REFUSAL_EXIT },
  'workflow get': { refused: REFUSAL_EXIT },
  'workflow list': { refused: REFUSAL_EXIT },
  'workflow notice': { refused: REFUSAL_EXIT },
  'workflow result': { refused: REFUSAL_EXIT },
  'workflow runs': { refused: REFUSAL_EXIT },
  'workflow test': { refused: REFUSAL_EXIT },
  'workflow types': { refused: REFUSAL_EXIT },
  'workflow wait': {
    answered: {
      code: 0,
      means: 'The run ended, needs attention or lost its owner; the output says which',
    },
    failed: { code: 1, means: 'The wait failed or was used wrongly' },
    refused: REFUSAL_EXIT,
    deadline: { code: 3, means: '--timeout passed first; the run or start is still live' },
  },
  'workflow wake': {
    refused: REFUSAL_EXIT,
    engineChanged: {
      code: 75,
      means:
        'With --watch: Archon changed. The installed wake job starts its watch again; a watch\n' +
        'you ran by hand stays stopped until you start it',
    },
  },
} as const satisfies Readonly<Record<string, Exits>>;

/** The commands that refuse with codes of their own. */
export type RefusingPath = {
  [P in keyof typeof COMMAND_EXITS]: (typeof COMMAND_EXITS)[P] extends {
    refused: typeof REFUSAL_EXIT;
  }
    ? P
    : never;
}[keyof typeof COMMAND_EXITS];

type CodesOf<E> = E extends Exits ? E[keyof E]['code'] : never;

/** What command `P` ends with: 0, 1, or a code it declares. */
export type CommandExit<P extends keyof typeof COMMAND_EXITS> =
  PlainExit | CodesOf<(typeof COMMAND_EXITS)[P]>;

/** What the result of operation `N` gives: 0, 1, or a code it declares. */
export type OperationExit<N> = N extends keyof typeof OPERATION_EXITS
  ? PlainExit | CodesOf<(typeof OPERATION_EXITS)[N]>
  : PlainExit;

declare const listed: unique symbol;
/** What the CLI may end with: 0, 1, or a code one of the functions below took from its owner. */
export type CliExit = PlainExit | (number & { readonly [listed]: true });

export function commandExit<P extends keyof typeof COMMAND_EXITS>(
  _path: P,
  code: CommandExit<P>
): CliExit {
  return code as CliExit;
}

export function operationExit<N extends string>(_name: N, code: OperationExit<N>): CliExit {
  return code as CliExit;
}

export function refusalExit(): CliExit {
  return REFUSAL_EXIT.code as number as CliExit;
}

/** The code of the process a command ran in its place: `serve`'s server, `doctor --cwd`'s doctor. */
export function childExit(code: number): CliExit {
  return code as CliExit;
}

/**
 * Reserved launcher/child status for a workflow that ran and recorded failure. A plain non-zero
 * status cannot distinguish that outcome from a child that died during the startup window. It is
 * private to Archon's own processes, so no declaration above lists it and help never shows it.
 */
export const DETACHED_RUN_FAILED_EXIT_CODE = 90;

export type RunFailedExit = 1 | typeof DETACHED_RUN_FAILED_EXIT_CODE;

/** The reserved status is private to detached children; foreground workflow failures stay at 1. */
export class WorkflowRunFailedError extends Error {
  readonly exitCode: RunFailedExit;

  constructor(reason: string | undefined, detachedChild: boolean) {
    super(`Workflow failed: ${String(reason)}`);
    this.name = 'WorkflowRunFailedError';
    this.exitCode = detachedChild ? DETACHED_RUN_FAILED_EXIT_CODE : 1;
  }
}

/** Continuation commands wrap failures, so preserve a workflow-owned status through causes. */
export function resolveCliExitCode(error: unknown): RunFailedExit {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (current instanceof WorkflowRunFailedError) return current.exitCode;
  }
  return 1;
}
