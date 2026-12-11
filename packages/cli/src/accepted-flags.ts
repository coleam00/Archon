/**
 * The flags each command reads: the one declaration the dispatch guard checks argv against
 * (`rejectUndeclaredFlag`), so a flag another command reads is refused before anything starts
 * instead of being parsed and dropped. The parser accepts every flag of every command
 * (`cliArgOptions`); this is what narrows it per command.
 *
 * Pure: no I/O and no command code, so dispatch stays light.
 */
import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { OperationDeclaration } from '@archon/core/operations/operation';
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { type CliFlag, GLOBAL_FLAGS } from './args';
import { OPERATION_FLAGS } from './routes/operator-operations';

type Flags = readonly CliFlag[];

/** Every gated workflow command that resolves a run or project reads the chat project scope. */
const CHAT = CHAT_PROJECT_ID_ARG;

const WORKFLOW_RUN_FLAGS = [
  CHAT,
  'project',
  'branch',
  'from',
  'from-branch',
  'base',
  'base-branch',
  'workflow-source',
  'no-worktree',
  'folder',
  'container',
  'adopt',
  'supersedes',
  'item',
  'conversation-id',
  'detach',
  'no-wait',
  'dry-run',
  'stubs',
  'stubs-init',
  'default-stubs',
  'exec-code',
  'pause-at-gates',
  'input',
  'input-file',
  'model',
  'config',
  'config-from-run',
  // The private handoff the detached parent appends to its child's argv (workflow-detach.ts).
  'internal-detached-run-config',
  'internal-detached-run-id',
  'internal-detached-worktree-identifier',
] as const satisfies Flags;

/** The item writes that name their item by `--item <key>` or `--item-of <run-id>`. */
const ITEM_TARGET = [CHAT, 'item', 'item-of'] as const satisfies Flags;

/** A gate answer's flags. Run flags are refused first, with what the run keeps instead. */
const GATE_ANSWER = [CHAT, 'detach', 'occurrence', 'as'] as const satisfies Flags;

/**
 * The non-global flags each command path reads, besides the operations' (`acceptedFlagsServing`).
 * A path is the words after `archon`; the longest declared prefix of argv's first four
 * positionals is the one that applies, and it lists every flag it reads: nothing is inherited
 * from a shorter path.
 */
const COMMAND_FLAGS: Readonly<Record<string, Flags>> = {
  ai: ['scope', 'effort'],
  auth: [],
  chat: [],
  complete: ['force'],
  continue: [],
  doctor: [],
  forge: ['data', 'data-file'],
  help: [],
  hold: ['project', 'item', 'reason'],
  home: [],
  isolation: [],
  'isolation cleanup': ['merged', 'include-closed', 'release-gone'],
  // remove and status take no flag of their own; only install reads --interval.
  'isolation cleanup schedule': [],
  'isolation cleanup schedule install': ['interval'],
  metrics: ['since', 'until', 'subject', 'compare', 'by-model', 'by-dimension', 'project'],
  pack: [],
  'pack bindings': [
    'repo',
    'host',
    'run-as',
    'out',
    'config',
    'workflow-source',
    'only',
    'labellers',
    'force',
    'apply',
    'schedule',
    'dry-run',
  ],
  'pack graph': ['workflow-source'],
  plugin: [],
  project: [],
  'project add': ['folder', 'base-branch'],
  'project remove': ['force'],
  'project set': ['base-branch', 'clear-base-branch'],
  provider: [],
  script: ['out', 'check'],
  serve: ['port', 'download-only', 'no-wake'],
  setup: ['scope', 'force', 'providers', 'spawn'],
  skill: ['pack'],
  state: [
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
  ],
  telemetry: [],
  tracker: [],
  trigger: [],
  'trigger check': ['require-bindings'],
  'trigger drain': ['host'],
  'trigger execute': ['host'],
  'trigger fire': [
    'binding',
    'config',
    'model',
    'delivery-id',
    'inputs',
    'input',
    'item',
    'no-item',
    'priority',
  ],
  'trigger list': ['limit'],
  'trigger recover-preparation': ['owner', 'yes'],
  // An installed timer's job still spells the binding file `--config`.
  'trigger schedule': ['binding', 'config'],
  update: ['dry-run', 'ref', 'backup-dir', 'workflow-source', 'wait-minutes', 'database-backed-up'],
  user: ['move'],
  validate: [],
  'validate workflows': ['workflow-source'],
  version: [],
  workflow: [],
  'workflow abandon': [CHAT, 'item', 'all-runs'],
  // The gate mode of `answer`; its ref mode is the operator operation's.
  'workflow answer': [CHAT, 'occurrence', 'choose', 'recommended', 'text', 'as'],
  'workflow approve': [...GATE_ANSWER, 'comment'],
  'workflow artifacts': [CHAT],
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
  ],
  'workflow attention label': [CHAT, 'occurrence', 'set', 'unset'],
  'workflow cancel': [CHAT, 'item', 'all-runs'],
  'workflow change': [...ITEM_TARGET, 'change'],
  'workflow cleanup': ['retention', 'orphans', 'yes'],
  'workflow end': [CHAT, 'item', 'as'],
  'workflow end-turn': [CHAT],
  'workflow event': [CHAT, 'run-id', 'type', 'data'],
  'workflow get': [CHAT, 'events', 'throughput'],
  'workflow items': [CHAT, 'limit', 'since', 'until', 'after'],
  'workflow landing': [...ITEM_TARGET, 'branch', 'from', 'from-branch'],
  'workflow link': [...ITEM_TARGET, 'kind', 'to', 'from', 'end', 'as'],
  'workflow list': ['full'],
  'workflow logs': [CHAT, 'follow', 'format'],
  'workflow merged': [...ITEM_TARGET, 'change', 'at', 'commit'],
  'workflow notice': ['label'],
  'workflow pause': [CHAT, 'as'],
  'workflow priority': [...ITEM_TARGET, 'clear'],
  'workflow reject': [...GATE_ANSWER, 'reason'],
  'workflow reset-sessions': ['scope', 'node', 'yes'],
  'workflow respond': [...GATE_ANSWER, 'recommended', 'text'],
  'workflow result': [CHAT, 'project-of'],
  'workflow resume': [CHAT, 'detach'],
  'workflow rule': [CHAT, 'item', 'withdraw', 'as'],
  'workflow run': WORKFLOW_RUN_FLAGS,
  'workflow runs': [CHAT, 'all', 'status', 'limit', 'open', 'item', 'item-of', 'throughput'],
  'workflow signal': ['event', 'occurrence', 'resume-at', 'data'],
  'workflow status': [CHAT, 'events', 'all', 'lost'],
  'workflow test': [],
  'workflow title': [...ITEM_TARGET, 'text'],
  'workflow types': ['out', 'check'],
  'workflow wait': [CHAT, 'item', 'timeout'],
  // The installed wake job runs `workflow wake --watch --json --sources <file>`.
  'workflow wake': ['watch', 'sources'],
  // remove and status take no flag of their own; only install reads --interval.
  'workflow wake schedule': [],
  'workflow wake schedule install': ['interval'],
};

/** Flags by command path. */
export type AcceptedFlagTable = Readonly<Record<string, readonly string[]>>;

/**
 * The flags each command path reads, for a CLI that serves these operations: the commands'
 * own, and on each operation's path its declared input flags and the operation flags. An
 * operation accepts the chat project scope so that it refuses it itself, saying why. A path
 * that is both a command mode and an operation reads the flags of both.
 */
export function acceptedFlagsServing(
  declarations: Readonly<Record<string, OperationDeclaration>>
): AcceptedFlagTable {
  const accepted: Record<string, readonly string[]> = { ...COMMAND_FLAGS };
  for (const { cli } of Object.values(declarations)) {
    const path = cli.command.join(' ');
    accepted[path] = [
      ...new Set([...(accepted[path] ?? []), CHAT, ...Object.keys(cli.input), ...OPERATION_FLAGS]),
    ];
  }
  return accepted;
}

/** The flags each command path of the CLI as it ships reads. */
export const ACCEPTED_FLAGS: AcceptedFlagTable = acceptedFlagsServing(operatorDeclarations);

/** A declared command path and every flag it accepts, global flags included. */
export interface AcceptedFlags {
  path: string;
  flags: ReadonlySet<string>;
}

/**
 * The accepted flags of the longest declared path argv's positionals begin with, or
 * undefined when the command itself is undeclared: that is refused as an unknown command.
 */
export function acceptedFlagsFor(
  positionals: readonly string[],
  accepted: AcceptedFlagTable = ACCEPTED_FLAGS
): AcceptedFlags | undefined {
  for (let depth = Math.min(positionals.length, 4); depth > 0; depth--) {
    const path = positionals.slice(0, depth).join(' ');
    const flags = Object.hasOwn(accepted, path) ? accepted[path] : undefined;
    if (flags !== undefined) return { path, flags: new Set([...GLOBAL_FLAGS, ...flags]) };
  }
  return undefined;
}

/**
 * The flags an operator who typed one probably meant, offered when the path accepts them.
 * `--inputs <file>` is `trigger fire`'s, `--input-file` is `workflow run`'s, and
 * `--base-branch` registers a project where `--base` overrides a run's base.
 */
export const DID_YOU_MEAN: Partial<Record<CliFlag, Flags>> = {
  inputs: ['input', 'input-file'],
  'input-file': ['inputs'],
  'base-branch': ['base'],
};
