import { groupEntry } from './options';
import type { CommandHelp, FlagHelp, HelpGroup } from './types';

const scopeFlags: FlagHelp[] = [
  { spec: '--install', description: 'Use install scope instead of a project' },
  {
    spec: '--project <id|name|key>',
    description: 'Outside a run: this project instead of the cwd project',
  },
];

const heldFlag: FlagHelp = {
  spec: '--held',
  description: 'In a run: refuse the write unless the run holds the live lease',
};

const leaseFlags: FlagHelp[] = [
  { spec: '--lease', description: "In a run: take the document's lease in the same write" },
  { spec: '--release-lease', description: 'In a run: give the lease back in the same write' },
  heldFlag,
];

const ifRevisionFlag: FlagHelp = {
  spec: '--if-revision <n>',
  description: 'Write only when the latest revision is n',
};

const FAILURE = 'on failure { ok: false, error, code, reason? }';

const stateCommands: CommandHelp[] = [
  {
    kind: 'command',
    command: 'state',
    subcommand: 'get',
    spec: 'state get <name> [--raw | --json]',
    description: 'Read the latest value and revision',
    prints: `always one JSON document, { scope, name, revision, value, lease }; with --raw the\ntext alone; ${FAILURE}`,
    scopedFlags: [
      { spec: '--raw', description: 'Print a text value as it is, without JSON' },
      ...scopeFlags,
    ],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'put',
    spec: 'state put <name> --if-revision <n> [--raw] [--lease|--release-lease] [--held] [--json]',
    description: 'Replace the value with JSON (or --raw text) from stdin',
    prints: `always one JSON document, the scope and the revision written; ${FAILURE}`,
    scopedFlags: [
      {
        spec: '--if-revision <n>',
        description: 'The revision this write replaces (required); 0 creates the document',
      },
      { spec: '--raw', description: 'Store stdin as text instead of reading it as JSON' },
      ...leaseFlags,
      ...scopeFlags,
    ],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'patch',
    spec: 'state patch <name> [--if-revision <n>] [--lease|--release-lease] [--held] [--json]',
    description: 'Apply {ops:[...]} from stdin to the latest value',
    prints: `always one JSON document, the scope and the revision written; ${FAILURE}`,
    scopedFlags: [ifRevisionFlag, ...leaseFlags, ...scopeFlags],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'delete',
    spec: 'state delete <name> [--if-revision <n>] [--held] [--json]',
    description: 'Mark a document deleted; a later put can create it again',
    prints: `always one JSON document, the scope and the tombstone's revision; ${FAILURE}`,
    deletes:
      'the value, by appending a tombstone revision. state log still shows the earlier\nrevisions, until workflow cleanup --yes removes old ones',
    scopedFlags: [ifRevisionFlag, heldFlag, ...scopeFlags],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'log',
    spec: 'state log <name> [--limit <n>] [--json]',
    description: 'Read revisions newest first, including writers and operations',
    prints: `always one JSON document, { scope, name, revisions }; ${FAILURE}`,
    scopedFlags: [{ spec: '--limit <n>', description: 'At most n revisions' }, ...scopeFlags],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'list',
    spec: 'state list [--prefix <p>] [--values] [--json]',
    description: 'List document names with their latest revision and writer',
    prints: `always one JSON document, { scope, documents }; ${FAILURE}`,
    scopedFlags: [
      { spec: '--prefix <p>', description: 'Only documents whose name starts with p' },
      { spec: '--values', description: 'Only live documents, each with its value and lease' },
      ...scopeFlags,
    ],
  },
  {
    kind: 'command',
    command: 'state',
    subcommand: 'claim',
    spec: 'state claim [--json]',
    description:
      'In a run: take the lease of the first document in [{name, ifRevision}, ...] from stdin that is still at that revision and not leased by a live run',
    prints: `always one JSON document, { scope, claimed, skipped }; claimed is null when none could be\ntaken; ${FAILURE}`,
    scopedFlags: scopeFlags,
  },
];

export const stateHelp: HelpGroup = {
  entries: [
    groupEntry('state', 'Read and audit durable project or install JSON documents', stateCommands),
  ],
  scopedOnly: stateCommands,
};
