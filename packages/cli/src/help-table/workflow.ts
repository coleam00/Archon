import type { HelpGroup } from './types';

const ALL_RUNS_FLAG = {
  spec: '--all-runs',
  description: 'With --item: act on every matching run instead of refusing when several match',
};

export const workflowHelp: HelpGroup = {
  entries: [
    {
      command: 'workflow',
      subcommand: 'list',
      spec: 'workflow list [name] [--full] [--json]',
      description:
        'List compact workflow descriptions\nUse <name> --full for one exact description',
      scopedFlags: [
        {
          spec: '--full',
          description:
            'When given with a name, show the exact description instead of the compact preview',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'run',
      spec: 'workflow run <name> [msg]',
      description:
        'Run a workflow with optional message\nWith no name, --supersedes <run-id> starts that run again from its record',
    },
    {
      command: 'workflow',
      subcommand: 'status',
      spec: 'workflow status',
      description: 'Show running/paused workflows for this project',
      scopedFlags: [{ spec: '--lost', description: 'Only runs whose owner process is gone' }],
    },
    {
      command: 'workflow',
      subcommand: 'runs',
      spec: 'workflow runs',
      description: 'List recent runs (all statuses) for this project',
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
      command: 'workflow',
      subcommand: 'get',
      spec: 'workflow get <run-id>',
      description: 'Show detail for a single run (any status)',
      scopedFlags: [
        {
          spec: '--throughput',
          description: 'Show effective output tok/s per recorded agent attempt and run',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'artifacts',
      spec: 'workflow artifacts <run-id> [path]',
      description: "List a run's artifact files, or print one",
    },
    {
      command: 'workflow',
      subcommand: 'logs',
      spec: 'workflow logs <run-id>',
      description: "Print or follow a run's JSONL transcript",
    },
    {
      command: 'workflow',
      subcommand: 'wait',
      spec: 'workflow wait <run-id> | --item <key>',
      description:
        'Block until the run ends or needs attention\nWith --item: until any live run on the item does; names the run',
    },
    {
      command: 'workflow',
      subcommand: 'attention',
      spec: 'workflow attention [<run-id>]',
      description:
        'List, count or stream the attention queue, or read the item one run stands for\n(defaults to the current project)',
      scopedFlags: [
        {
          spec: '--ref <ref>',
          description:
            'Read the open item the queue lists under that ref; refused (exit 2) once it closed or moved',
        },
        { spec: '--project <id|name|key>', description: 'Scope to another project' },
        { spec: '--all', description: 'The whole install' },
        { spec: '--label <k=v>', description: 'Exact label match; repeat to require several' },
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
        {
          spec: '--after <cursor>',
          description:
            'With --watch --protocol: replay readable events after a cursor; gaps may remain',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'attention label',
      spec: 'workflow attention label <run-id> --occurrence <id>',
      description: 'Set or remove labels on the attention wait a run is paused at',
      scopedFlags: [
        { spec: '--set <k=v>', description: 'Set a label; repeatable' },
        { spec: '--unset <k>', description: 'Remove a label; repeatable' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'pause',
      spec: 'workflow pause <run-id>',
      description:
        "Request a pause before a running run's next node; a run with no node left completes\nOnce paused it keeps its slot and item; resume it with 'workflow resume'",
    },
    {
      command: 'workflow',
      subcommand: 'resume',
      spec: 'workflow resume <run-id>',
      description: 'Resume a failed, paused or killed run from completed nodes',
    },
    {
      command: 'workflow',
      subcommand: 'wake',
      spec: 'workflow wake [--watch] [--json]',
      description: 'Wake due continuations across this install',
      scopedFlags: [
        {
          spec: '--watch',
          description:
            'Repeat serial passes every 5 seconds; drain execution on shutdown;\n' +
            'exit 75 when Archon is updated, for the supervisor to restart',
        },
        { spec: '--json', description: 'One JSON document per pass' },
        {
          spec: '--sources <file>',
          description:
            'The ARCHON_WEBHOOK_SOURCES file for this process only; install records\n' +
            "the installing shell's ARCHON_WEBHOOK_SOURCES in the job this way",
        },
        {
          spec: 'schedule install|remove|status',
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
    {
      command: 'workflow',
      subcommand: 'signal',
      spec: 'workflow signal <full-run-id>',
      description: 'Signal and wake an event wait; use --occurrence for an exact match',
      scopedFlags: [
        { spec: '--event <name>', description: 'Required event name' },
        { spec: '--occurrence <id>', description: 'Exact occurrence from metadata.wait.pauseId' },
        {
          spec: '--resume-at <ISO timestamp>',
          description: 'Legacy deadline selector; cannot distinguish equal-deadline occurrences',
        },
        { spec: '--data <JSON>', description: 'Optional signal payload' },
        { spec: '--json', description: 'Report signal and execution separately' },
      ],
    },

    {
      command: 'workflow',
      subcommand: 'cancel',
      spec: 'workflow cancel --run <run-id> | --project <project> --item <key>',
      description:
        "Stop a pending or running run (stops an owning process first; a queued one before it starts)\nWith --item: the item's pending or running run; refuses when several are\nA refusal exits 2; with --json it prints { ok: false, refusal: { code, message } }",
      scopedFlags: [
        {
          spec: '--all',
          description: 'With --item: cancel each pending or running run of the item',
        },
        {
          spec: '--data-file <path|->',
          description: 'Instead of the flags: { run } or { project, item, all? } as JSON',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'abandon',
      spec: 'workflow abandon <run-id> | --item <key>',
      description:
        "Mark a run cancelled, stopping a live owner first\nWith --item: the item's pending, running or paused run; refuses when several are",
      scopedFlags: [ALL_RUNS_FLAG],
    },
    {
      command: 'workflow',
      subcommand: 'end-turn',
      spec: 'workflow end-turn <run-id>',
      description: 'Record a request to end stalled tools or reported work',
    },
    {
      command: 'workflow',
      subcommand: 'respond',
      spec: 'workflow respond <run-id> <decision> [text]',
      description:
        "Resolve a paused gate with any of its declared decisions\n('approve'/'reject' are sugar for the dedicated commands)",
      scopedFlags: [
        {
          spec: '--recommended',
          description:
            'In place of <decision> [text]: answer an attention wait with the option it\n' +
            'recommends; needs --occurrence, takes --text, refused when it recommends none',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'answer',
      spec: 'workflow answer --ref <ref>',
      description: 'Answer a paused gate or attention wait, or an ask, by its ref',
      scopedFlags: [
        {
          spec: '--choose <id>',
          description:
            'A choice the pause accepts: a gate decision or a declared option; repeat for a multi_select (omit for a message form)',
        },
        {
          spec: '--recommended',
          description: 'In place of --choose: the option the wait or ask recommends',
        },
        { spec: '--text <text>', description: 'Free text recorded with the answer' },
        {
          spec: '<run-id> --occurrence <id>',
          description:
            'In place of --ref, for an attention wait only: its run and the occurrence workflow wait --json reports',
        },
        {
          spec: '--data-file <path|->',
          description:
            'With no other answer flag: the answer as JSON { ref, choose?, recommended?, text? },\nfrom a file or stdin, so its text needs no shell quoting',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'withdraw',
      spec: 'workflow withdraw --ref <ref>',
      description:
        'Withdraw an ask, or the open waits (wait:<run-id>), a completed run left;\nit closes unanswered',
      scopedFlags: [
        { spec: '--data-file <path|->', description: 'Instead of --ref: { ref } as JSON' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'reset-sessions',
      spec: 'workflow reset-sessions <workflow-name>',
      description:
        'Delete persisted sessions for a workflow (omits --scope only with --yes; [--node <id>] [--json])',
      scopedFlags: [
        {
          spec: '--scope <key>',
          description: 'Limit the reset to one scope (omit to delete every scope; requires --yes)',
        },
        {
          spec: '--node <id>',
          description:
            'Limit the reset to one node in the selected scope, or every scope with --yes when --scope is omitted',
        },
        {
          spec: '--yes',
          description: 'Confirm cross-scope reset; refused without --scope or --yes',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'rule',
      spec: 'workflow rule --item <key> -- <text>',
      description:
        "Record a ruling on an item of this project: a decision made without a question.\nEvery later read of the item shows it with the answers; prints the ruling's id",
      scopedFlags: [
        {
          spec: '--withdraw <ruling-id>',
          description: 'Withdraw a ruling instead; the record stays and says it was withdrawn',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'end',
      spec: 'workflow end --item <key> -- <reason>',
      description:
        'End an item of this project: nothing more will happen on it. Its stop leaves attention and\nreads show who ended it and why; a newer run or start opens it again. Refused while anything\non the item is active or waiting, naming it',
    },
    {
      command: 'workflow',
      subcommand: 'link',
      spec: 'workflow link --item <key> --kind <kind> --to <key>',
      description:
        "Record a link from one item of this project to another: depends_on, part_of or\nduplicate_of, read from --item to --to. Recording it again leaves one link; prints the link's id",
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description:
            'In place of --item: the item the run is on, in its own project; link it --to\nanother item, or --from another item to it',
        },
        {
          spec: '--end <link-id>',
          description: 'End a link instead; the record stays and says who ended it and when',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'items',
      spec: 'workflow items',
      description:
        "This project's items with a run started in a window (default the last 30 days),\neach with all its runs, questions, answers and merge, ordered by item id",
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
      command: 'workflow',
      subcommand: 'result',
      spec: 'workflow result <run-id> --project-of <run-id>',
      description:
        "A run's returned result and outcome, read only in the project of the run\n--project-of names (archon:script runResult())",
    },
    {
      command: 'workflow',
      subcommand: 'merged',
      spec: 'workflow merged --item <key> --change <ref> --at <ISO>',
      description:
        "Record that an item's change merged, as the forge reported it. Recorded once:\na second report keeps the first",
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: 'In place of --item: the item the run is on, in its own project',
        },
        { spec: '--change <ref>', description: 'The merged change, such as its pull request URL' },
        { spec: '--at <ISO>', description: 'When the forge says it merged' },
        { spec: '--commit <sha>', description: 'The merge commit, when the forge reported one' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'title',
      spec: 'workflow title --item <key> --text <title>',
      description:
        'Set what an item is called. Every read of the item returns it beside the key.\nSetting it again replaces it',
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: 'In place of --item: the item the run is on, in its own project',
        },
        { spec: '--text <title>', description: 'The title' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'landing',
      spec: 'workflow landing --item <key> --branch <name> [--from <start-point>]',
      description:
        "Record the branch an item's change lands on. Every fresh run on the item, and on\nan item part_of it that records none, is cut from it and proposes against it.\nRecording again replaces it. With --from, first create the branch on the remote",
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: 'In place of --item: the item the run is on, in its own project',
        },
        { spec: '--branch <name>', description: 'The branch the item lands on' },
        {
          spec: '--from <start-point>',
          description:
            "Create the branch on the remote from this commit or branch (<remote>/main for the\nremote's tip) before recording; an existing branch is left as it is",
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'change',
      spec: 'workflow change --item <key> --change <ref>',
      description:
        "Record the change proposed for an item, such as its pull request URL. A run's end on\nthe item records a merge the forge reports for it, however it was merged.\nRecording again replaces it",
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: 'In place of --item: the item the run is on, in its own project',
        },
        { spec: '--change <ref>', description: 'The change, such as its pull request URL' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'priority',
      spec: 'workflow priority --item <key> [--clear]',
      description:
        'Give an item priority. Its queued starts, and those of items part_of it, go ahead of\nordinary queued starts on each resource at the next drain; a held slot is never taken',
      scopedFlags: [
        {
          spec: '--item-of <run-id>',
          description: 'In place of --item: the item the run is on, in its own project',
        },
        {
          spec: '--clear',
          description:
            "Remove the item's own priority; one it has from a work order stays until\ncleared there",
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'notice',
      spec: 'workflow notice <text>',
      description:
        'Inside a workflow node: say what the run did, for whoever watches attention\nwith --notices. Never pauses the run and cannot be answered',
      scopedFlags: [
        { spec: '--label <k=v>', description: 'A label to filter and count by; repeatable' },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'event',
      spec: 'workflow event emit',
      description: 'Emit a workflow event into a run',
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
      command: 'workflow',
      subcommand: 'test',
      spec: 'workflow test [<name>|<folder>|<path>]',
      description:
        'Run declared dry-run fixtures (fixtures/*.stubs.yaml) for a\nworkflow, a workflow folder or pack (by name or directory\npath); relative paths resolve from the invoking directory before the\nrepository root. With no target, runs every fixture. Never creates a\nrun or contacts a provider; exec-code fixtures execute in a\nscratch worktree of HEAD',
    },
    {
      command: 'workflow',
      subcommand: 'types',
      spec: 'workflow types <name|folder|path>',
      description:
        "Generate TypeScript for each node's output_format: the node\noutput types and every enum's values. A pack (by name or\ndirectory path) writes <pack>/.shared/outputs.generated.ts; a single\nworkflow needs --out. --check exits 1 when the file is stale",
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
      command: 'script',
      subcommand: 'types',
      spec: 'script types',
      description:
        "Print the TypeScript declaration of the archon:script module a workflow\nscript imports, for an editor or tsc over a pack's scripts",
      scopedFlags: [
        {
          spec: '--out <file>',
          description: 'File to write instead of stdout, relative to the invoking directory',
        },
        {
          spec: '--check',
          description: 'Write nothing; exit 1 naming the file when it is missing or stale',
        },
      ],
    },
    {
      command: 'script',
      subcommand: 'preload',
      spec: 'script preload',
      description:
        'Write the preload file that provides the archon:script module, to run or\ntest a workflow script outside a run: bun --preload <file> script.ts',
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
  scopedOnly: [
    {
      command: 'workflow',
      subcommand: 'approve',
      spec: 'workflow approve <run-id>',
      description: 'Approve a paused gate (sugar for workflow respond <run-id> approve)',
      scopedFlags: [
        {
          spec: '--comment <text>',
          description:
            'Comment to attach to the approval (also accepted as positional args after <run-id>)',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'reject',
      spec: 'workflow reject <run-id>',
      description: 'Reject a paused gate (sugar for workflow respond <run-id> reject)',
      scopedFlags: [
        {
          spec: '--reason <text>',
          description:
            'Reason to record with the rejection (also accepted as positional args after <run-id>)',
        },
      ],
    },
    {
      command: 'workflow',
      subcommand: 'cleanup',
      spec: 'workflow cleanup [days]',
      description:
        'Delete terminal runs older than N days (default: 7) with their artifacts, logs and frozen sources',
      scopedFlags: [
        {
          spec: '--orphans',
          description:
            'Instead, list files of runs that have no row (deleted earlier), older than 6 hours',
        },
        {
          spec: '--retention',
          description:
            'Instead, list the files and streamed provider event rows of runs that ended more than retention.days ago, which retention removes while keeping their rows and every other event',
        },
        {
          spec: '--yes',
          description: 'With --orphans or --retention, remove what is listed',
        },
      ],
    },
  ],
};
