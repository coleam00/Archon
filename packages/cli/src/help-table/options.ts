import { CHAT_PROJECT_ID_ARG } from '@archon/paths/workflow-scope';
import type { CliAddress } from '@archon/core/operations/operation';
import { ACCEPTED_FLAGS } from '../accepted-flags';
import { RUN_PROJECT_CONFLICT_FLAGS } from '../dispatch-guards';
import { OPERATION_FLAGS } from '../routes/operator-operations';
import type { FlagHelp, FlagOwner } from './types';

/** The commands that accept `flag`, as help owners, from the flag declaration. */
function ownersAccepting(flag: string): FlagOwner[] {
  return Object.entries(ACCEPTED_FLAGS)
    .filter(([, flags]) => (flags as readonly string[]).includes(flag))
    .map(([path]) => {
      const [command = '', ...subcommand] = path.split(' ');
      return { command, subcommand: subcommand.join(' ') };
    });
}

/** Every flag in global --help order; owners select a scoped help's slice. */
export const orderedFlags: FlagHelp[] = [
  {
    spec: `--${CHAT_PROJECT_ID_ARG} <id>`,
    description:
      'Confine chat workflow commands to a registered project ID; refused by the ref commands\n(attention --ref, answer --ref, withdraw), which read a ref across the install',
    owners: ownersAccepting(CHAT_PROJECT_ID_ARG),
  },
  {
    spec: '--cwd <path>',
    description: 'Override working directory (default: current directory)',
    owners: [],
  },
  {
    spec: '--project <id|name>',
    description: `Bind to a registered repository (see project list). Definitions come from the base branch\nwith --cwd's uncommitted changes on top; isolated execution uses the registered checkout.\nUse --no-worktree to execute in --cwd.\nCannot combine with ${RUN_PROJECT_CONFLICT_FLAGS.map(flag => `--${flag}`).join(', ')}.`,
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--branch, -b <name>',
    description: 'Create worktree for branch (or reuse existing)',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--from, --from-branch <name>',
    description: 'Create new branch from specific start point',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--base-branch <name>',
    description:
      'Initial repository registration only; omit to follow the remote default. Use --base for a run override.',
    owners: [
      { command: 'workflow', subcommand: 'run' },
      { command: 'project', subcommand: 'add' },
    ],
  },
  {
    spec: '--base <branch>',
    description: 'Per-dispatch base override for epic slices (worktree cut-from + PR target)',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--workflow-source <path>',
    description:
      "Read the workflow, its commands and scripts from this checkout root as it is\n(<path>/.archon/workflows), instead of the base branch with --cwd's uncommitted changes on top\n(--cwd stays the workspace the run acts on)",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--no-worktree',
    description: 'Run on branch directly without worktree isolation',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--folder',
    description:
      'Register the target directory (the project add path, else the current directory), with or without git, as a folder project; workflow run runs in place',
    owners: [
      { command: 'workflow', subcommand: 'run' },
      { command: 'project', subcommand: 'add' },
    ],
  },
  {
    spec: '--container',
    description: 'Run a folder project in container isolation',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--input <name>=<value>',
    description:
      "Supply a declared workflow input; for 'trigger fire': set one event input as text; repeat per input",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--input-file <name>=<path>',
    description: "Supply a declared workflow input from a file's contents; repeat per input",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--model <name>=<spec>',
    description: 'Rebind small/medium/large or @alias for one run; repeat per binding',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--config <path>',
    description: 'Load a sparse YAML config layer for one fresh workflow run',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--config-from-run <run-id>',
    description: 'Start a fresh run with the run config another run was started with',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--adopt <run-id>',
    description:
      "Start a new run adopting a terminal run's worktree/branch + artifacts ($ADOPTED_RUN_DIR)",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--supersedes <run-id>',
    description:
      "Record this fresh run as replacing the prior run's open item; with a workflow name, no lane inheritance,\n" +
      "and when it names the same workflow, the prior run's recorded inputs, each --input replacing the one it names.\n" +
      'With no name, start that run again from its record: project, workflow, source, base, inputs and\n' +
      'checkout hand-off; an explicit --base wins over the recorded base',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--dry-run',
    description:
      'Simulate workflow DAG control flow without creating a run or contacting a provider',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--stubs <path>',
    description: 'YAML node-output map for --dry-run',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--stubs-init <path>',
    description:
      'Write a dry-run stub scaffold and exit; omits child workflows.\n' +
      'Reached child workflows need authored stubs unless fan-out items resolve to [].',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--default-stubs',
    description:
      'Fill missing reached AI, bash, and script nodes with validated placeholders during --dry-run.\n' +
      'With --exec-code, unstubbed bash/script nodes execute locally instead. Explicit stubs suppress bodies, not probes.\n' +
      'Reached child workflows need authored stubs unless fan-out items resolve to [].',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--exec-code',
    description:
      'Execute trusted unstubbed bash/script bodies and loop until_bash probes locally during --dry-run, even with --default-stubs.\n' +
      'Explicit stubs suppress bodies, not probes; default is no code execution.',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--pause-at-gates',
    description: 'Stop a dry-run at approval gates instead of auto-approving',
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--providers <ids>',
    description: 'Add comma-separated maintained providers, skipping the setup provider question',
    owners: [{ command: 'setup' }],
  },
  {
    spec: '--spawn',
    description: 'Open setup wizard in a new terminal window (for setup command)',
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
      'Output machine-readable JSON (list/status/get/artifacts/wait/attention/runs/approve/reject/respond/answer/cancel/pause/abandon/resume, project list/add/config)',
    owners: [],
  },
  {
    spec: '--events',
    description: 'For verbose JSON status/get: output raw event rows instead of node summaries',
    owners: [
      { command: 'workflow', subcommand: 'status' },
      { command: 'workflow', subcommand: 'get' },
    ],
  },
  {
    spec: '--occurrence <id>',
    description:
      "For 'workflow approve/reject/respond/answer/attention label': refuse the write unless the run is still\npaused at this occurrence (the 'occurrence' that 'workflow wait --json' reports; required by\nanswer <run-id> and attention label; answer --ref refuses it)",
    owners: [
      { command: 'workflow', subcommand: 'approve' },
      { command: 'workflow', subcommand: 'reject' },
      { command: 'workflow', subcommand: 'respond' },
      { command: 'workflow', subcommand: 'answer' },
      { command: 'workflow', subcommand: 'attention label' },
    ],
  },
  {
    spec: '--as <name>',
    description:
      "For 'workflow approve/reject/respond/answer/rule/end/link/pause': the name the answerer declares for itself,\nrecorded with an attention wait's answer, a ruling, an end, a link or a pause as a claim (never checked; refused at a gate)",
    owners: [
      { command: 'workflow', subcommand: 'approve' },
      { command: 'workflow', subcommand: 'reject' },
      { command: 'workflow', subcommand: 'respond' },
      { command: 'workflow', subcommand: 'answer' },
      { command: 'workflow', subcommand: 'rule' },
      { command: 'workflow', subcommand: 'end' },
      { command: 'workflow', subcommand: 'link' },
      { command: 'workflow', subcommand: 'pause' },
    ],
  },
  {
    spec: '--detach',
    description:
      "Run 'workflow run'/'approve'/'reject'/'respond'/'resume' in a detached background child (resume returns after acceptance, before completion)",
    owners: [
      { command: 'workflow', subcommand: 'run' },
      { command: 'workflow', subcommand: 'approve' },
      { command: 'workflow', subcommand: 'reject' },
      { command: 'workflow', subcommand: 'respond' },
      { command: 'workflow', subcommand: 'resume' },
    ],
  },
  {
    spec: '--no-wait',
    description:
      "For 'workflow run': refuse instead of waiting, naming the holding run when another run\nholds the checkout or another run of the workflow on the same --item is not terminal,\nthe resource when the workflow's resource is full, or the holds that keep the start",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--lost',
    description:
      "For 'workflow status': show only active runs reported unreachable: their recorded owner on this host does not answer",
    owners: [{ command: 'workflow', subcommand: 'status' }],
  },
  {
    spec: '--all',
    description: "For 'workflow status/runs': list across all projects (ignore cwd scope)",
    owners: [
      { command: 'workflow', subcommand: 'status' },
      { command: 'workflow', subcommand: 'runs' },
    ],
  },
  {
    spec: '--status <status>',
    description: "For 'workflow runs': filter to one status (running, completed, failed, ...)",
    owners: [{ command: 'workflow', subcommand: 'runs' }],
  },
  {
    spec: '--item <key>',
    description:
      "The item a 'workflow run' or 'trigger fire' start belongs to; for 'workflow runs': read the item's runs, open questions and answers; for 'workflow rule': the item the ruling is on; for 'workflow end': the item to end; for 'workflow merged': the item whose change merged; for 'workflow landing': the item whose landing branch is recorded; for 'workflow change': the item whose change is recorded; for 'workflow title': the item the title is set on; for 'workflow priority': the item to give priority or clear it on; for 'workflow link': the item the link is from; for 'workflow wait/cancel/abandon': the item whose runs to wait on or act on",
    owners: [
      { command: 'workflow', subcommand: 'run' },
      { command: 'workflow', subcommand: 'runs' },
      { command: 'workflow', subcommand: 'rule' },
      { command: 'workflow', subcommand: 'end' },
      { command: 'workflow', subcommand: 'merged' },
      { command: 'workflow', subcommand: 'landing' },
      { command: 'workflow', subcommand: 'change' },
      { command: 'workflow', subcommand: 'title' },
      { command: 'workflow', subcommand: 'priority' },
      { command: 'workflow', subcommand: 'link' },
      { command: 'workflow', subcommand: 'wait' },
      { command: 'workflow', subcommand: 'cancel' },
      { command: 'workflow', subcommand: 'abandon' },
      { command: 'trigger', subcommand: 'fire' },
    ],
  },
  {
    spec: '--no-item',
    description:
      "For 'trigger fire': start the run on no item instead of inheriting the firing run's item",
    owners: [{ command: 'trigger', subcommand: 'fire' }],
  },
  {
    spec: '--priority',
    description:
      "For 'trigger fire': give the start's item priority once, when the fire is accepted",
    owners: [{ command: 'trigger', subcommand: 'fire' }],
  },
  {
    spec: '--open',
    description:
      "For 'workflow runs': the open-work inbox — failed runs nothing has adopted or superseded; items whose end holds are left out",
    owners: [{ command: 'workflow', subcommand: 'runs' }],
  },
  {
    spec: '--limit <n>',
    description:
      "For 'workflow runs': max rows (default 20); for 'workflow items': items a page (default 20, at most 100)",
    owners: [
      { command: 'workflow', subcommand: 'runs' },
      { command: 'workflow', subcommand: 'items' },
    ],
  },
  {
    spec: '--timeout <seconds>',
    description: "For 'workflow wait': give up after N seconds (default: wait indefinitely)",
    owners: [{ command: 'workflow', subcommand: 'wait' }],
  },
  {
    spec: '--follow',
    description: "For 'workflow logs': stream appended rows until the run ends",
    owners: [{ command: 'workflow', subcommand: 'logs' }],
  },
  {
    spec: '--format <jsonl|text>',
    description:
      "For 'workflow logs': jsonl (default) prints the exact transcript;\ntext renders it as progress lines for a human",
    owners: [{ command: 'workflow', subcommand: 'logs' }],
  },
  {
    spec: '--conversation-id <id>',
    description:
      "Correlation id for the run's messages. It creates no\nconversation and no persist_session scope",
    owners: [{ command: 'workflow', subcommand: 'run' }],
  },
  {
    spec: '--port <port>',
    description: "Override server port for 'serve' (default: 3090)",
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--download-only',
    description: 'Download server and web UI without starting the server',
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--no-wake',
    description:
      "For 'serve': continue no paused runs and record no waker pass; another waker continues them",
    owners: [{ command: 'serve' }],
  },
  {
    spec: '--force',
    description:
      "For 'setup': overwrite existing values instead of merging\nFor 'complete': remove even when safety checks block it",
    owners: [{ command: 'setup' }, { command: 'complete' }],
  },
];

/**
 * The help rows of an operator operation's input flags, from its declaration, so an input
 * flag an operation gains is in its help with no second edit.
 */
export function inputFlagRows(cli: CliAddress): FlagHelp[] {
  return Object.entries(cli.input).flatMap(([flag, input]) =>
    input === undefined
      ? []
      : [
          {
            spec: 'value' in input ? `--${flag} ${input.value}` : `--${flag}`,
            description: input.description,
          },
        ]
  );
}

/** The help rows of the flags every operator operation takes besides its input flags. */
export const OPERATION_FLAG_ROWS: Readonly<Record<(typeof OPERATION_FLAGS)[number], FlagHelp>> = {
  'data-file': {
    spec: '--data-file <path|->',
    description:
      'In place of the input flags: the input as JSON keyed by their names, from a file\nor stdin, so its text needs no shell quoting',
  },
  as: {
    spec: '--as <name>',
    description: 'The name the answerer declares for itself, recorded as a claim (never checked)',
  },
};

/**
 * Every whole `--name` token a help spec shows, such as `from` and `from-branch` in
 * `--from, --from-branch <name>`, or `occurrence` in `<run-id> --occurrence <id>`.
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
