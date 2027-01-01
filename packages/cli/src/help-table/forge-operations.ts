/**
 * The subcommands of `archon forge`. Loaded at CLI startup to tell a mistyped word, so it
 * imports only types from `@archon/forge`.
 */
import type { ForgeRequest } from '@archon/forge/operations';

/** Every forge operation the CLI sends to a plugin, with its help. */
export const forgeOperationDescriptions = {
  resolve: 'Resolve an explicit remote through optional forge plugins',
  'checks.state': 'Observe checks for an explicit qualified pull request',
  'checks.commit': 'Observe checks on a commit, the default branch head or a named branch head',
  'checks.logs': "Read the end of one check unit's log",
  'workitem.view': 'Read a qualified work item',
  'workitem.create': 'Create an issue or recover its canonical marker',
  'workitem.labels.set': 'Set and verify the complete issue label set',
  'workitem.label.add': 'Add one label to an issue or pull request, keeping the rest',
  'workitem.label.remove': 'Remove one label from an issue or pull request, keeping the rest',
  'workitem.assignee.add': 'Assign one user to an issue, keeping its other assignees',
  'workitem.assignee.remove': 'Unassign one user from an issue, keeping its other assignees',
  'actor.self': 'Read the forge account the plugin acts as for a repository',
  'repo.overview':
    'Read a repository at a glance: facts, issue and pull request counts with list URLs, and the newest open ones',
  'repo.identity': 'Read the path a repository has now, after a rename or transfer',
  'pr.of-commit': 'List the pull requests that contain a commit, in any state',
  'workitem.list': 'List open issues and pull requests that carry one label',
  'workitem.label.added': 'Read when a label was last added to an issue or pull request',
  'workitem.opened': 'List the open issues created since a time, without pull requests',
  'workitem.search': 'Search issues and pull requests in a repository by text',
  'workitem.comment.upsert': 'Write the one marked comment on an issue or pull request',
  'workitem.close': 'Close an issue with a reason and verify the result',
  'workitem.edit-body': 'Replace an issue body and verify the result',
  'workitem.comments': 'Read every comment on an issue or pull request with its author',
  'repo.labels.list': 'List repository label names',
  'repo.label.ensure': 'Explicitly ensure one repository label exists',
  'pr.view': 'Read a pull request by number or by qualified head',
  'pr.create': 'Open a pull request and verify it by reading it back',
  'pr.edit': 'Replace a pull request title, body or both at its head and verify the result',
  'pr.ready': 'Take a pull request out of draft and verify the result',
  'pr.draft': 'Convert a pull request to draft and verify the result',
  'pr.close': 'Close a pull request without merging and verify the result',
  'pr.push':
    "Push a commit to a pull request's head branch, a fork's included, and verify the result",
  'pr.merge': 'Merge a pull request pinned to its approved head',
  'checks.rerun': 'Rerun selected failed checks at a revision',
  'pr.reviews': 'Read submitted reviews and root review comments',
  'pr.threads': 'Read every review thread with its comments, creation times and resolution',
  'pr.merge-state':
    'Read how far a pull request is behind its base branch and whether it merges into it',
  'pr.head': "Read a pull request's head commit and the ref that fetches it",
  'pr.files': 'Read every file a pull request changes, with its patch',
  'repo.file': "Read one file's text at a commit",
  'pr.thread.reply': 'Reply on one review thread and verify the reply',
  'pr.thread.resolve': 'Resolve one review thread and verify the result',
  'pr.review.submit':
    'Submit a comment review with inline findings at one commit (presentation, not a gate)',
  'attachment.put': 'Store an image in the repository and return a link a comment can embed',
  'comment.upsert': 'Write the one marked comment on a pull request',
} satisfies Record<ForgeRequest['op'], string>;

/** What `archon forge` answers itself, without an operation. */
export const forgeCommandDescriptions = {
  metadata: 'Inspect trusted plugin metadata for a host without credentials or forge operations',
  check:
    'Check before a run spends that a plugin serves a host, supports the named\noperations and has a credential; for a remote or repo whose plugin serves\npr.view, one pr.view by head proves the forge accepts the credential, so it\nneeds pull-request read on the repository. Fails with the reason',
};

/** Every word `archon forge` takes; `checks` is short for `checks.state`. */
export const forgeSubcommands: readonly string[] = [
  'checks',
  ...Object.keys(forgeCommandDescriptions),
  ...Object.keys(forgeOperationDescriptions),
];
