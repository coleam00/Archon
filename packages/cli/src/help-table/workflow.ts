import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { inputFlagRows, OPERATION_FLAG_ROWS, operationEntry } from './options';
import type { HelpGroup } from './types';

export const workflowHelp: HelpGroup = {
  entries: [
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'list',
      spec: 'workflow list [name] [--full] [--json]',
      description:
        'List compact workflow descriptions\nUse <name> --full for one exact description',
      prints: 'each workflow, then those that failed to load; with --json, { workflows, errors }',
      scopedFlags: [
        {
          spec: '--full',
          description:
            'When given with a name, show the exact description instead of the compact preview',
        },
      ],
    },
    operationEntry(
      'runStart',
      "Start a run as the console, the API and chat do: recorded for this install's host,\nwhich admits, queues or refuses it, then follow its output to its end and exit with\nits result (0 completed, 1 failed or cancelled; 0 when it waits for an operator).\nCtrl-C stops following, leaves the run or queued start as it is, and prints how to end it.\nA refusal exits 2. --json does not follow: it prints the start once it is admitted or\nqueued, as --no-follow does, or { ok: false, refusal: { code, message } }"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'dry-run',
      spec: 'workflow dry-run <name> [--json]',
      description:
        "Trace a workflow's DAG through the simulator, without creating a run or contacting a provider.\nIt reads workflows as a run does: the project's base branch, with the uncommitted files of\nthis directory on top. One committed only on a local branch is not found. A folder project,\nor a directory in no repository, is read as it is",
      prints:
        'the trace, node by node, with its outcome; with --stubs-init, the file it wrote;\nwith --json, the same as one JSON document',
      scopedFlags: [
        { spec: '--message <text>', description: "The traced run's message, its $ARGUMENTS" },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'try',
      spec: 'workflow try --workflow <name> --project <project> [--source <dir>] [--json]',
      description:
        "Start a run, as 'workflow run' does, of a workflow read from a local checkout as it is\n(<dir>/.archon/workflows, default: the current directory) instead of the project's",
      prints:
        "what workflow run prints: the run's output until it ends;\nwith --no-follow or --json, the start once it is admitted or queued",
      scopedFlags: [
        {
          spec: '--source <dir>',
          description:
            'The checkout root whose .archon/workflows the workflow, its commands and scripts\nare read from (default: the current directory)',
        },
        ...inputFlagRows(operatorDeclarations.runStart.cli),
        OPERATION_FLAG_ROWS['data-file'],
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'status',
      spec: 'workflow status [--json]',
      description: 'Show running/paused workflows for this project',
      prints:
        'each active run with its owner and what it waits for, after any holds and the starts they keep;\nwith --json, { runs, ownerFilter, scopeFallback, holds, heldStarts }',
      scopedFlags: [{ spec: '--verbose, -v', description: "Add each run's per-node summary" }],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'runs',
      spec: 'workflow runs [--json]',
      description: 'List recent runs (all statuses) for this project',
      prints:
        "one line per run; with --item or --item-of, the item's runs, questions, answers and merge;\nwith --json, { runs, total, scopeFallback, ... }, or the item as one JSON document",
      scopedFlags: [
        {
          spec: '--throughput',
          description: 'Show effective output tok/s per run and model across listed runs',
        },
        {
          spec: '--verbose, -v',
          description: "With --json: add each run's per-node state and attention",
        },
        {
          spec: '--item-of <run-id>',
          description: "Read the item a run belongs to (its root run's item), as --item reads it",
        },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'get',
      spec: 'workflow get <run-id> [--json]',
      description: 'Show detail for a single run (any status)',
      prints:
        "the run's status, usage, attention, outcome and what it leaves behind;\nwith --json, the run's record with the same facts as one JSON document",
      scopedFlags: [
        { spec: '--verbose, -v', description: 'Add the per-node summary and each loop round' },
        {
          spec: '--throughput',
          description: 'Show effective output tok/s per recorded agent attempt and run',
        },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'artifacts',
      spec: 'workflow artifacts <run-id> [path] [--json]',
      description: "List a run's artifact files, or print one",
      prints:
        "the paths of the files, or with a path the file's content as it is;\nwith --json, { runId, artifactsDir, files, internalFiles, unreadable }, or { runId, path, content }\nfor a text file",
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'logs',
      spec: 'workflow logs <run-id>',
      description: "Print or follow a run's JSONL transcript",
      prints:
        'the transcript, one JSON document per line, or text with --format text; what the follower\nitself says goes to stderr. It refuses --json',
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'wait',
      spec: 'workflow wait <run-id> | --item <key> [--json]',
      description:
        'Block until the run ends or needs attention\nWith --item: until a run on the item, live or waiting to start, does; names the run',
      prints:
        'the run and what it needs, or how it ended; what it waits on goes to stderr;\nwith --json, { ok, action, runId, result, ... }, and with --item { ok, action, item, results }',
    },
    // Written here, not derived: the command's list, count and stream modes are not
    // operations; its operations' flags show in its Options blocks.
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'attention',
      spec: 'workflow attention [<run-id>] [--json]',
      description:
        'List, count or stream the attention queue, wait for it to change, or read the item one\nrun stands for (defaults to the current project)',
      prints:
        "the items, the counts, or one run's item; with --watch, each change as it happens;\nwith --json, { ok, action, ... } as one JSON document, or with --watch one per line",
      scopedFlags: [
        {
          spec: '--sort age|label:<key>',
          description: 'Oldest pause first (default), or by a label',
        },
        {
          spec: '--count-by project|label:<key>|answerer',
          description: 'Count items per project or per label value; with --since also per answerer',
        },
        {
          spec: '--since <40m|7d|24h|2w|ISO>',
          description:
            'With --count-by: count the attention waits opened since then, answered or\n' +
            'still open, by the labels each opened with, and how many carried a\n' +
            'recommendation and were answered as recommended',
        },
        {
          spec: '--watch',
          description:
            'Stream what needs someone until stopped: open items first, then items that\n' +
            'open, change or close, and runs that fail or lose their owner\n' +
            'A degraded warning means coverage may have gaps:\n' +
            'https://archon.diy/getting-started/operate/#stream-the-queue',
        },
        {
          spec: '--notices',
          description:
            'With --watch: also what happened to work nobody has to act on (a run\n' +
            'completed, was cancelled or resumed, or emitted a notice)\n' +
            'With --since and no --watch: list the notices runs emitted since then, one\n' +
            'line each, or count them with --count-by project|label:<key>',
        },
        {
          spec: '--protocol',
          description:
            'With --watch: the full sync protocol for programs (ready, bookmark,\n' +
            'every run end and resume)',
        },
      ],
    },
    operationEntry(
      'runPause',
      "Request a pause before a running run's next node; a run with no node left completes\nOnce paused it keeps its slot and item; resume it with 'workflow resume'\nWith --item: the item's running run; refuses when several are\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'runResume',
      "Resume a failed, paused or killed run from completed nodes, in a background owner\nWith --item: the item's failed or paused run; refuses when several are\nReturns once the run continues; follow it with 'workflow logs <run-id> --follow'\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message, final } }"
    ),
    operationEntry(
      'runRestart',
      "Start a stopped run again from its record, without its completed nodes: its workflow,\nmessage, inputs, definitions, item, base branch and checkout hand-off, recorded as\nreplacing it; the new run starts in the background\nWith --item: the run attention lists as the item's stop\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'wake',
      spec: 'workflow wake [--watch] [--json]',
      description: 'Wake due continuations across this install',
      prints:
        'per pass, the continuations it accepted, the runs it started and what it observed;\nwith --json, one JSON document for each. schedule prints what it did or found',
      deletes:
        'with --watch, at the start and then on the cleanup interval, the files and streamed provider\nevents of runs that ended more than retention.days ago; their rows stay. A single pass deletes\nno run files. With schedule remove, the job and its last-pass record',
      scopedFlags: [
        {
          spec: '--watch',
          description:
            'Repeat serial passes every 5 seconds; drain execution on shutdown;\n' +
            'exit 75 when Archon is updated, for the supervisor to restart',
        },
        {
          spec: '--sources <file>',
          description:
            'Reads nothing: an earlier version recorded it in the job, and the wake says\n' +
            'to run archon event move',
        },
        {
          spec: 'schedule install|remove|status [--json]',
          description:
            "Manage this install's wake --watch job (launchd, systemd user timer,\n" +
            'or Task Scheduler); status says whether it is installed and loaded,\n' +
            "and how the job's watch ended its last pass",
        },
        {
          spec: 'schedule install --interval <seconds>',
          description:
            'Seconds before an exited watch starts again (default: 5;\n' +
            'Windows: whole minutes, default 60)',
        },
      ],
    },
    operationEntry(
      'waitSignal',
      'Signal the event wait a ref names, as workflow get and status show it'
    ),
    operationEntry(
      'runCancel',
      "Cancel a pending run before it starts, or a running or paused one while a process executes it\nA run no process executes is refused, unchanged; the refusal says what ends it\nWith --item: the item's pending or running run; refuses when several are\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'runAbandon',
      "Mark a run cancelled, stopping a live owner first, and release its worktrees\nWith --item: the item's pending, running or paused run; refuses when several are\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'runReleaseContainer',
      "Remove again an ended container run's managed container that its own teardown left behind,\nas a container_leaked attention item names it\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'runDeleteOld',
      'List runs that ended more than n days ago (default: 7), and state revisions older than that;\nwith --yes, delete them with their artifacts, logs and frozen sources\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'runRemoveOrphanFiles',
      'List the files of runs this store has no row for; with --yes, remove them\nRefuses to remove while this home also holds another store history'
    ),
    operationEntry(
      'runRetireFiles',
      'List the files and streamed provider events of runs that ended more than retention.days\nago; with --yes, remove them, keeping their rows and every other event'
    ),
    operationEntry(
      'runEndTurn',
      "Record a request to end a running run's stalled turns, discarding their unfinished work;\nthe run keeps running, and its owner ends a stall still observed at its next check\nWith --item: the item's running run with a stalled turn\n--data-file may add stalls: the ones you saw; refused if they changed since\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry('attentionAnswer', 'Answer a paused attention wait, or an ask, by its ref'),
    operationEntry(
      'attentionWithdraw',
      'Withdraw an ask, or the open waits (wait:<run-id>), a completed run left;\nit closes unanswered'
    ),
    operationEntry(
      'attentionClaim',
      "Claim an attention item by its ref before working it: another operator's answer is refused\n(claim_held) until the lease ends (--minutes, default 15, at most 120) or you release it.\nClaiming again renews it; --as names who holds it"
    ),
    operationEntry(
      'attentionRelease',
      'Release your claim on an attention item by its ref, so another operator can claim it'
    ),
    operationEntry(
      'attentionLabel',
      "Set or remove labels on the attention wait a ref names; only a paused run's\nwait: attention takes labels"
    ),
    operationEntry(
      'nodeSessionReset',
      "Delete a workflow's persisted per-node sessions, so its nodes start fresh: in one scope\n(--scope), or in every scope (--all-scopes); --node narrows it to one node\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'rulingRecord',
      'Record a ruling on an item: a decision made without a question. Every later read of the\nitem shows it with the answers; lists the starts already waiting on the item that will run\nwithout it, with how to stop each. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'rulingWithdraw',
      'Withdraw a ruling by its id; the record stays and says so. Lists the waiting starts that\nwill run with it still standing. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'itemOrder',
      "Order an issue or pull request by its URL: finds the project's registered order binding\n(archon pack bindings --apply registers a pack's) and fires it, as trigger fire would.\nRefused when the item is already in work, naming what it is at. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'itemEnd',
      // The operation's own summary, which says what stays listed after an end.
      `${operatorDeclarations.itemEnd.http.summary}\nReads show who ended it and why. Refused while anything on the item is active or waiting,\nnaming it; --as records who ends it. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }`
    ),
    operationEntry(
      'linkRecord',
      'Record a link from one item to another of the same project: depends_on, part_of or\nduplicate_of, read from --item to --to. Recording it again leaves one link. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'linkWithdraw',
      'Withdraw a link by its id; the record stays and says who withdrew it and when. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'itemList',
      "A project's items, run or not, by where they stand now, most recently active first;\nwithout --state, every item not done or resting, so what is in flight or needs a decision\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'items',
      spec: 'workflow items [--json]',
      description:
        "This project's items with a run started in a window (default the last 30 days),\neach with all its runs, questions, answers and merge, ordered by item id: the history read\n(item list reads where items stand now)",
      prints:
        'each item with its runs, questions, answers and merge;\nwith --json, one page { window, items, next, ... }',
      scopedFlags: [
        { spec: '--since <40m|7d|24h|2w|ISO>', description: 'Start of the window' },
        { spec: '--until <ISO>', description: 'End of the window, exclusive (default now)' },
        {
          spec: '--after <cursor>',
          description: "Read the page after the one that returned this 'next' cursor",
        },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'result',
      spec: 'workflow result <run-id> --project-of <run-id> [--json]',
      description:
        "A run's returned result and outcome, read only in the project of the run\n--project-of names (archon:script runResult())",
      prints:
        'its workflow, status, outcome and the returned value as JSON;\nwith --json, the same as one JSON document, or { ok: false, runId, error }',
      scopedFlags: [
        {
          spec: '--project-of <run-id>',
          description: 'The run whose project may read the result (required)',
        },
      ],
    },
    operationEntry(
      'itemMergeRecord',
      "Record that an item's change merged, as the forge reported it. Recorded once: a second\nreport keeps the first; never creates the item. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'landingRecord',
      "Record the branch an item's change lands on. Every fresh run on the item, and on\nan item part_of it that records none, is cut from it and proposes against it.\nRecording again replaces it. With --from, first create the branch on the remote. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'itemConfigSet',
      'Set the run config an item runs on from its next start; without --item, every open item\nof the project. Runs in progress and queued starts keep theirs, and are listed. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'itemTitleSet',
      'Set what an item is called, writing the item on first use. Every read of the item returns\nit beside the key. Setting it again replaces it. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'itemPrioritySet',
      'Give an item priority, writing the item on first use. Its queued starts, and those of items\npart_of it, go ahead of ordinary queued starts on each resource at the next drain; a held\nslot is never taken. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }'
    ),
    operationEntry(
      'itemPriorityWithdraw',
      "Remove an item's own priority; one it has from a work order it is part_of stays until\nwithdrawn there. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    operationEntry(
      'itemChangeRecord',
      "Record the change proposed for an item, such as its pull request URL. A run's end on\nthe item records a merge the forge reports for it, however it was merged. Recording\nagain replaces it. Admin only\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'notice',
      spec: 'workflow notice <text> [--json]',
      description:
        'Inside a workflow node: say what the run did, for whoever watches attention\nwith --notices. Never pauses the run and cannot be answered',
      prints:
        'how many notices the run has recorded, of how many it may; with --json, { ok, action, ... }',
      scopedFlags: [
        { spec: '--label <k=v>', description: 'A label to filter and count by; repeatable' },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'event',
      spec: 'workflow event emit --run-id <id> --type <event-type> [--data <json>]',
      description: 'Emit a workflow event into a run',
      prints: 'the event type and the run it was recorded on',
      scopedFlags: [
        {
          spec: '--run-id <id>',
          description: 'Target run for the event (required)',
        },
        {
          spec: '--type <event-type>',
          description: 'Event type to emit (required)',
        },
        {
          spec: '--data <json>',
          description: 'JSON payload for the event (optional)',
        },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'test',
      spec: 'workflow test [<name>|<folder>|<path>] [--json]',
      description:
        'Run declared dry-run fixtures (fixtures/*.stubs.yaml) for a\nworkflow, a workflow folder or pack (by name or directory\npath); relative paths resolve from the invoking directory before the\nrepository root. With no target, runs every fixture. Never creates a\nrun or contacts a provider; exec-code fixtures execute in a\nscratch worktree of HEAD',
      prints:
        'one result per fixture, then the totals and the workflows that failed to load;\nwith --json, { results, passed, failed, errors }',
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'types',
      spec: 'workflow types <name|folder|path> [--json]',
      description:
        "Generate TypeScript for each node's output_format: the node\noutput types and every enum's values. A pack (by name or\ndirectory path) writes <pack>/.shared/outputs.generated.ts; a single\nworkflow needs --out. --check exits 1 when the file is stale",
      prints:
        'the file and whether it was written, unchanged, up to date or stale;\nwith --json, { ok, status, path, nodes, workflows, ... }',
      scopedFlags: [
        {
          spec: '--out <file>',
          description: 'File to write, relative to the invoking directory',
        },
        {
          spec: '--check',
          description: 'Write nothing; exit 1 naming the file when it is missing or stale',
        },
      ],
    },
    {
      kind: 'command',
      command: 'script',
      subcommand: 'types',
      spec: 'script types [--json]',
      description:
        "Print the TypeScript declaration of the archon:script module a workflow\nscript imports, for an editor or tsc over a pack's scripts",
      prints:
        'the declaration; with --out, the file and whether it was written;\nwith --out and --json, { ok, path, status }',
      scopedFlags: [
        {
          spec: '--out <file>',
          description:
            'File to write instead of stdout, relative to the invoking directory;\n--check and --json need it',
        },
        {
          spec: '--check',
          description:
            'With --out: write nothing; exit 1 naming the file when it is missing or stale',
        },
      ],
    },
    {
      kind: 'command',
      command: 'script',
      subcommand: 'preload',
      spec: 'script preload --out <file> [--json]',
      description:
        'Write the preload file that provides the archon:script module, to run or\ntest a workflow script outside a run: bun --preload <file> script.ts',
      prints: 'the file and whether it was written; with --json, { ok, path, status }',
      scopedFlags: [
        {
          spec: '--out <file>',
          description: 'File to write, relative to the invoking directory (required)',
        },
        {
          spec: '--check',
          description: 'Write nothing; exit 1 naming the file when it is missing or stale',
        },
      ],
    },
  ],
};
