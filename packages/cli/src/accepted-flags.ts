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
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { type CliFlag, declaredFlags, GLOBAL_FLAGS } from './args';
import { type Declarations, OPERATION_FLAGS, operationOf } from './routes/operator-operations';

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
  // The run a resume's detached owner continues (`cliContinueRun`, workflow-detach.ts).
  'internal-resume-run',
] as const satisfies Flags;

/** The item writes that name their item by `--item <key>` or `--item-of <run-id>`. */
const ITEM_TARGET = [CHAT, 'item', 'item-of'] as const satisfies Flags;

/**
 * The non-global flags each command mode reads, by path: the words after `archon`. An operator
 * operation's flags are its declaration's (`operationFlags`), not listed here.
 */
export const COMMAND_FLAGS: Readonly<Record<string, Flags>> = {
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
  // remove and status take no flag of their own; run is the installed job's own argv.
  'home backup-schedule': [],
  'home backup-schedule install': ['to', 'keep', 'interval', 'inside-home'],
  'home backup-schedule run': ['to', 'keep', 'inside-home', 'schedule-id'],
  isolation: [],
  // Bare, it prints the usage of the two cleanups, which their mode flags select.
  'isolation cleanup': [],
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
  'workflow priority': [...ITEM_TARGET, 'clear'],
  'workflow reset-sessions': ['scope', 'node', 'yes'],
  'workflow result': [CHAT, 'project-of'],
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

/**
 * Command modes a flag selects within a path, each with every flag it reads. `attention
 * --watch` streams the queue, so it reads the scope flags but no list shape (`--sort`,
 * `--count-by`) and no window (`--since`): the stream starts now.
 */
const FLAG_MODES: Readonly<Record<string, { selectedBy: CliFlag; flags: Flags }>> = {
  'workflow attention': {
    selectedBy: 'watch',
    flags: [CHAT, 'project', 'all', 'label', 'watch', 'protocol', 'notices', 'after'],
  },
};

/**
 * The flags one operation reads besides the global flags: its input flags, in kebab case,
 * its mode flag, and the operation flags, without `--as` when it records no declared name
 * (`refusesAs`).
 */
export function operationFlags(cli: CliAddress): readonly string[] {
  const taken = cli.refusesAs ? OPERATION_FLAGS.filter(flag => flag !== 'as') : OPERATION_FLAGS;
  return [...declaredFlags({ cli }).map(([flag]) => flag), ...taken];
}

/** The `workflow` subcommands a CLI serving these operations dispatches, sorted. */
export function workflowSubcommands(declarations: Declarations = operatorDeclarations): string[] {
  const paths = [
    ...Object.keys(COMMAND_FLAGS),
    ...Object.values(declarations).map(({ cli }) => cli.command.join(' ')),
  ];
  const names = paths.flatMap(path => {
    const [command, subcommand] = path.split(' ');
    return command === 'workflow' && subcommand !== undefined ? [subcommand] : [];
  });
  return [...new Set(names)].sort();
}

/**
 * The mode an invocation runs, with every flag it accepts, global flags included: a command
 * mode by its path, or an operator operation by its CLI address.
 */
export type CommandMode =
  | { kind: 'command'; path: string; flags: ReadonlySet<string> }
  | { kind: 'operation'; path: string; cli: CliAddress; flags: ReadonlySet<string> };

/**
 * The mode `archon <positionals>` with these flags runs: the one decision of which flags an
 * invocation accepts, which the dispatch guard enforces and the help test checks help
 * against. The operation argv selects, chosen as dispatch chooses it (`operationOf`), or else
 * the command mode of the longest declared path argv's first four positionals begin with, or
 * the mode a flag selects within it (`FLAG_MODES`); a path lists every flag it reads, and
 * inherits none from a shorter path. Undefined when the
 * command itself is undeclared: that is refused as an unknown command.
 */
export function modeOf(
  positionals: readonly string[],
  values: Readonly<Record<string, unknown>>,
  declarations: Declarations = operatorDeclarations
): CommandMode | undefined {
  const operation = operationOf(declarations, positionals[0], positionals[1], values);
  if (operation !== undefined) {
    const { cli } = declarations[operation];
    const flags = new Set([...GLOBAL_FLAGS, ...operationFlags(cli)]);
    return { kind: 'operation', path: cli.command.join(' '), cli, flags };
  }
  for (let depth = Math.min(positionals.length, 4); depth > 0; depth--) {
    const path = positionals.slice(0, depth).join(' ');
    const flags = Object.hasOwn(COMMAND_FLAGS, path) ? COMMAND_FLAGS[path] : undefined;
    if (flags === undefined) continue;
    const flagMode = Object.hasOwn(FLAG_MODES, path) ? FLAG_MODES[path] : undefined;
    if (flagMode !== undefined && values[flagMode.selectedBy] !== undefined)
      return {
        kind: 'command',
        path: `${path} --${flagMode.selectedBy}`,
        flags: new Set([...GLOBAL_FLAGS, ...flagMode.flags]),
      };
    return { kind: 'command', path, flags: new Set([...GLOBAL_FLAGS, ...flags]) };
  }
  return undefined;
}

/**
 * The flags some mode of each command path reads, for help: one help entry serves every mode
 * of its path, so it may show any flag one of them reads, and each row says which.
 */
export const ACCEPTED_FLAGS: Readonly<Record<string, readonly string[]>> = (() => {
  const accepted: Record<string, readonly string[]> = { ...COMMAND_FLAGS };
  for (const { cli } of Object.values(operatorDeclarations)) {
    const path = cli.command.join(' ');
    accepted[path] = [...new Set([...(accepted[path] ?? []), ...operationFlags(cli)])];
  }
  return accepted;
})();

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
