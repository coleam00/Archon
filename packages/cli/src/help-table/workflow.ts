import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import { STATUS_PAGE } from '../utils/status-page';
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
        "List the workflows a start of this project can run: those of its base branch as last fetched,\nwith the uncommitted files of the project's checkout on top. It names those a start cannot run,\nsuch as one committed only on your branch. Outside a project it lists the folder as it is.\nUse <name> --full for one exact description",
      prints:
        'which base branch it read and when that was last fetched, each workflow, those a start\ncannot run and why, then those that failed to load; with --json,\n{ workflows, errors, notStartable, definitions }, the last two only for a project',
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
      "Start a run as the console, the API and chat do: recorded for this install's host,\nwhich admits, queues or refuses it, then follow its output to its end and exit with\nits result. Ctrl-C stops following, leaves the run or queued start as it is, and prints how\nto end it. --json does not follow: it prints the start once it is admitted or queued, as\n--no-follow does"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'dry-run',
      spec: 'workflow dry-run <name> [--json]',
      description:
        "Trace a workflow's DAG through the simulator, without creating a run or contacting a provider.\nIt looks for the workflow as a run does: on the project's base branch, with the uncommitted\nfiles of this directory on top, so one committed only on a local branch is not found. One that\nsets worktree.enabled: false there is then traced as this directory has it, also when the base\nbranch cannot be read. A folder project, or a directory in no repository, is read as it is",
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
      prints: `each active run with its owner and what it waits for, after any holds and the starts they keep:
the newest ${String(STATUS_PAGE)}, or with --lost every lost one;
with --json, the document of \`workflow runs --json\` for these runs, with ownerFilter, holds and
heldStarts, and on each run notice, attentionItems, waits and unread. When there are more runs,
total counts them, next is not null, and the rest, with the same project or --all, is
\`workflow runs --status running --status paused --after <next> --json\``,
      scopedFlags: [{ spec: '--verbose, -v', description: "Add each run's per-node summary" }],
    },
    operationEntry(
      'runList',
      "List this project's runs, newest start first; to ask what failed since a time, use --since"
    ),
    operationEntry(
      'runListEnded',
      'List the runs that failed since a time, by status or by the boolean outcome they completed\nwith, each with why; or, with --outcome, those that completed with that named outcome'
    ),
    operationEntry(
      'runListLimitWaits',
      "List the waits for a provider's limit in a window, over or not: how often and how long runs\nwaited, and for which provider. The time counts only the part inside the window, and runs that\nwaited side by side add up. Starts that a limit held back are not listed"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'runs',
      spec: 'workflow runs --item <key> [--json]',
      description: 'Read one item of this project',
      prints:
        "the item's runs, questions, answers and merge; with --json, the item as one JSON document",
      scopedFlags: [
        { spec: '--item <key>', description: "Read the item's runs, open questions and answers" },
      ],
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'runs',
      spec: 'workflow runs --item-of <run-id> [--json]',
      description: 'Read the item a run belongs to',
      prints: 'what --item prints',
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: "Read the item a run belongs to (its root run's item), as --item reads it",
        },
      ],
    },
    operationEntry(
      'runGet',
      "Read one run at any status: why it failed and how to go on, what it waits for or needs, its\nresult and what it leaves behind; or the start that still waits under the id. In the run's\nproject its short id works too"
    ),
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'get',
      spec: 'workflow get <run-id> --events [--json]',
      description: "Read one run's raw events",
      prints:
        'with --json, { ok, runId, events }: every event row as stored;\nwithout it, what workflow get prints',
      scopedFlags: [{ spec: '--events', description: "With --json: the run's raw event rows" }],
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
        'the transcript, one JSON document per line, or text with --format text; what the follower\nitself says goes to stderr',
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
        'List, count or stream the attention queue, wait for it to change, or read the item one\nrun stands for (defaults to the current project; outside a registered one the whole\ninstall, except that --wait refuses)',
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
            'recommendation and were answered as recommended; one that expired counts\n' +
            'as not answered',
        },
        {
          spec: '--watch',
          description:
            'Stream what needs someone until stopped: open items first, then items that\n' +
            'open, change or close, and runs that fail or lose their owner\n' +
            'Prints one line per change; --ref <ref> reads the entry it names in full\n' +
            'It says when it cannot read, and when it reads again. Any other degraded\n' +
            'warning means coverage may have gaps:\n' +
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
      "Request a pause before a running run's next node, loop round or list item\nWhat is running finishes first, a loop or list inside a round or an item and a\nsub-run included; a run with nothing left to start completes\nOnce paused it keeps its slot and item; resume it with 'workflow resume'\nWith --item: the item's running run; refuses when several are"
    ),
    operationEntry(
      'runResume',
      "Resume a failed, paused or killed run from completed nodes, in a background owner\nWith --item: the item's failed or paused run; refuses when several are\nWith --rerun: does a finished agent, bash or script step again, and everything that\ndepends on it, when what it recorded is out of date; every other result is kept\nReturns once the run continues; follow it with 'workflow logs <run-id> --follow'\nA refusal's final says whether resuming again can work without something else\nchanging the run first"
    ),
    operationEntry(
      'runRestart',
      "Start a stopped run again from its record, without its completed nodes: its workflow,\nmessage, inputs, definitions, item, base branch and checkout hand-off, recorded as\nreplacing it; the new run starts in the background\nWith --item: the run attention lists as the item's stop"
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
            'Repeat a pass every 5 seconds; on shutdown, finish the runs it resumed;\n' +
            'exit 75 when Archon changes: the installed job starts its watch again, and a\n' +
            'watch you ran by hand stays stopped until you start it.\n' +
            'With ARCHON_WEBHOOK_PORT and ARCHON_WEBHOOK_KEY set, also listen for signed\n' +
            'webhooks that only make it read at once',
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
      "Cancel a pending run before it starts, or a running or paused one while a process executes it\nA run no process executes is refused, unchanged; the refusal says what ends it\nWith --item: the item's pending or running run; refuses when several are"
    ),
    operationEntry(
      'runAbandon',
      "Mark a run cancelled, stopping a live owner first, and release its worktrees\nWith --item: the item's pending, running or paused run; refuses when several are"
    ),
    operationEntry(
      'runReleaseContainer',
      "Remove again an ended container run's managed container that its own teardown left behind,\nas a container_leaked attention item names it"
    ),
    operationEntry(
      'runEndProcesses',
      'End processes an ended run left running, as a processes_left attention item lists them;\none whose process id now belongs to another process is left alone\nCheck the list first: the run id is inherited, so a window or process someone opened later\nfrom one of these is listed too'
    ),
    operationEntry(
      'runDeleteOld',
      'List runs that ended more than n days ago (default: 7), and state revisions older than that;\nwith --yes, delete them with their artifacts, logs and frozen sources'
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
      "Record a request to end a running run's stalled turns, discarding their unfinished work;\nthe run keeps running, and its owner ends a stall still observed at its next check\nWith --item: the item's running run with a stalled turn\n--data-file may add stalls: the ones you saw; refused if they changed since"
    ),
    operationEntry(
      'runSteer',
      "Send a message to a running step's agent while it works; the step goes on\nThe run's owner hands it over at its next check, and the run's events say whether it was\nRefused when the run or the step is not running, or the step's agent takes no messages\nWith --item: the item's running run; --as records who sends it"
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
      "Delete a workflow's persisted per-node sessions, so its nodes start fresh: in one scope\n(--scope), or in every scope (--all-scopes); --node narrows it to one node"
    ),
    operationEntry(
      'rulingRecord',
      'Record a ruling on an item: a decision made without a question. Every later read of the\nitem shows it with the answers; lists the starts already waiting on the item that will run\nwithout it, with how to stop each'
    ),
    operationEntry(
      'rulingWithdraw',
      'Withdraw a ruling by its id; the record stays and says so. Lists the waiting starts that\nwill run with it still standing'
    ),
    operationEntry(
      'itemOrder',
      "Order an issue or pull request by its URL: finds the project's registered order binding\n(archon pack bindings --apply registers a pack's) and fires it, as trigger fire would.\nRefused when the item is already in work, naming what it is at"
    ),
    operationEntry(
      'itemEnd',
      // The operation's own summary, which says what stays listed after an end.
      `${operatorDeclarations.itemEnd.http.summary}\nReads show who ended it and why. Refused while anything on the item is active or waiting,\nnaming it; --as records who ends it`
    ),
    operationEntry(
      'linkRecord',
      'Record a link from one item to another of the same project: depends_on, part_of or\nduplicate_of, read from --item to --to. Recording it again leaves one link'
    ),
    operationEntry(
      'linkWithdraw',
      'Withdraw a link by its id; the record stays and says who withdrew it and when'
    ),
    operationEntry(
      'itemList',
      "A project's items, run or not, by where they stand now, most recently active first;\nwithout --state, every item not done or resting, so what is in flight or needs a decision"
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
      "Record that an item's change merged, as the forge reported it. Recorded once: a second\nreport keeps the first. A report that names the item's current pull request makes that\nread as merged, first or not. Never creates the item"
    ),
    operationEntry(
      'landingRecord',
      "Record the branch an item's change lands on. Fresh runs on the item, and on an item\npart_of it that records none, get it as $BASE_BRANCH, and their worktrees are cut from it.\nA run in the project's own checkout is refused, unless its workflow declares\nmutates_checkout: false; the files it reads are then that checkout's, not the branch's.\nRecording again replaces it. With --from, first create the branch on the remote"
    ),
    operationEntry(
      'itemConfigSet',
      'Set the run config an item runs on from its next start; without --item, every open item\nof the project. Runs in progress and queued starts keep theirs, and are listed'
    ),
    operationEntry(
      'itemTitleSet',
      'Set what an item is called, writing the item on first use. Every read of the item returns\nit beside the key. Setting it again replaces it'
    ),
    operationEntry(
      'itemPrioritySet',
      'Give an item priority, writing the item on first use. Its queued starts, and those of items\npart_of it, go ahead of every start without priority on each resource at the next drain; a held\nslot is never taken'
    ),
    operationEntry(
      'itemPriorityWithdraw',
      "Remove an item's own priority; one it has from a work order it is part_of stays until\nwithdrawn there"
    ),
    operationEntry(
      'itemChangeRecord',
      "Record the change proposed for an item, such as its pull request URL. A run's end on\nthe item records a merge the forge reports for it, however it was merged. So does a\nwaker while the item has no merge, no active run and no end. Once the item has a\nmerge, that of a later pull request needs a run's end or item merge-record.\nRecording again replaces it"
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
        'one result per fixture, the entries of fixtures/ it ignored, then the totals\nand the workflows that failed to load;\nwith --json, { results, passed, failed, errors }',
    },
    {
      kind: 'command',
      command: 'workflow',
      subcommand: 'types',
      spec: 'workflow types <name|folder|path> [--json]',
      description:
        "Generate TypeScript for each node's output_format: the node\noutput types and every enum's values. A pack (by name or\ndirectory path) writes <pack>/.shared/outputs.generated.ts; a single\nworkflow needs --out. --check fails when the file is stale",
      prints:
        'the file and whether it was written, unchanged, up to date or stale;\nwith --json, { ok, status, path, nodes, workflows, ... }',
      scopedFlags: [
        {
          spec: '--out <file>',
          description: 'File to write, relative to the invoking directory',
        },
        {
          spec: '--check',
          description: 'Write nothing; fail naming the file when it is missing or stale',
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
            'With --out: write nothing; fail naming the file when it is missing or stale',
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
          description: 'Write nothing; fail naming the file when it is missing or stale',
        },
      ],
    },
  ],
};
