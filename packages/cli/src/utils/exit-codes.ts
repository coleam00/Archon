/**
 * Every exit code `archon` ends with, and what it means: the one declaration a command returns
 * its code from and `--help` prints. Dispatch accepts only a `CliExit`, so a command that ends
 * with a code its declaration lacks fails the type check. Plain data: help and startup load it.
 */
import type { OperatorOperationName } from '@archon/core/operations/operator-declarations';

/** Success, and a failure or a wrong use: what any command ends with, declared or not. */
export type PlainExit = 0 | 1;

export interface ExitCode {
  code: number;
  /** What the code tells a script, as help prints it. */
  means: string;
  /** The subcommands that end with it, when a command's other subcommands do not. */
  only?: readonly string[];
  /** The subcommands that never end with it. */
  except?: readonly string[];
}

type Exits = Readonly<Record<string, ExitCode>>;

/** What 0 and 1 mean where a command or operation declares nothing closer. */
export const PLAIN_EXITS = [
  { code: 0, means: 'Done' },
  { code: 1, means: 'Failed, or used wrongly' },
] as const satisfies readonly ExitCode[];

/**
 * The refusal of an operator operation or a schedule command. The JSON `refusal.code` says
 * which refusal; scripts branch on it, never on the message.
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

/** The codes an operator operation's result gives, beside the refusal every operation has. */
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
        'The run failed, was cancelled or lost its process, or the command failed or was\n' +
        'used wrongly',
    },
    interrupted: { code: 130, means: 'Ctrl-C stopped following; the start or its run goes on' },
  },
  triggerWithdraw: {
    sourceLeft: {
      code: 1,
      means: 'Failed or used wrongly, or withdrawn with its captured source left on disk',
    },
  },
  runRemoveOrphanFiles: { unchecked: UNCHECKED_EXIT },
  runRetireFiles: { unchecked: UNCHECKED_EXIT },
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
      means: 'The operation returned an answer, but it could not be recorded on the run',
      except: ['metadata', 'check'],
    },
  },
  'home backup-schedule': { refused: REFUSAL_EXIT },
  'isolation cleanup schedule': { refused: REFUSAL_EXIT },
  metrics: {
    unknownSplit: {
      code: 2,
      means: 'No run ran the --by-model node, or no record has the --by-dimension key',
    },
    refused: { code: 4, means: 'The report was printed, but some records were refused' },
  },
  state: {
    noneClaimed: { code: 2, means: 'No document could be claimed', only: ['claim'] },
    conflict: {
      code: 3,
      means:
        'Nothing written: the revision moved, another run holds the lease, or --held was\n' +
        'given without holding it',
      only: ['put', 'patch', 'delete'],
    },
    invalid: {
      code: 4,
      means:
        'The document or patch is invalid or too large, or get --raw read a value\nthat is not text',
      only: ['get', 'put', 'patch'],
    },
    storeMismatch: {
      code: 5,
      means: 'In a run: this CLI opened a different store than the one the run is in',
    },
  },
  'workflow attention': {
    refused: REFUSAL_EXIT,
    unreadableCursor: {
      code: 4,
      means: 'With --watch: the --after cursor cannot be read; start again without --after',
    },
  },
  'workflow wait': {
    answered: {
      code: 0,
      means: 'The run ended, needs attention or lost its owner; the output says which',
    },
    failed: { code: 1, means: 'The wait failed, was used wrongly, or found no run to wait for' },
    deadline: { code: 3, means: '--timeout passed first; the run or start is still live' },
  },
  'workflow wake': {
    engineChanged: {
      code: 75,
      means: 'With --watch: Archon was updated; its supervisor should start it again',
    },
  },
} as const satisfies Readonly<Record<string, Exits>>;

type CodesOf<E> = E extends Exits ? E[keyof E]['code'] : never;

/** What command `P` ends with: 0, 1, or a code it declares. */
export type CommandExit<P extends keyof typeof COMMAND_EXITS> =
  | PlainExit
  | CodesOf<(typeof COMMAND_EXITS)[P]>;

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
