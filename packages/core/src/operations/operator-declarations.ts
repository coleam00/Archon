/**
 * What each operator operation is, as plain data: its name, its CLI address and its HTTP
 * address. The operator table (`./operator-operations`) joins every declaration here to its
 * implementation, and the type of that join checks the declaration against the
 * implementation's input, so the two cannot drift.
 *
 * The CLI reads this module at startup, to parse, route and print help, before it knows
 * whether any operation is selected; the implementations load only when one is. So this
 * module imports nothing at runtime: `check:cli-import-boundary` allows it on the CLI's
 * startup graph and proves it stays alone there.
 */
import type { OperationDeclaration } from './operation';

/** Why `--chat-project-id` does not apply to an operation on a ref. */
const REF_SCOPE =
  'a ref: a ref names one item across the install, and project scope on refs comes in a later change.';

/** Why `--chat-project-id` does not apply to an operation over every project. */
const INSTALL_SCOPE = 'this command: it covers every project registered in the install.';

export const operatorDeclarations = {
  get: {
    name: 'get',
    cli: {
      command: ['workflow', 'attention'],
      input: { ref: 'string' },
      selectedBy: 'ref',
      usage:
        'Usage: archon workflow attention --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/attention/item',
      summary: 'Read the open attention item a ref names',
      names: { input: 'GetAttentionItemQuery', result: 'GetAttentionItemResponse' },
      failure: 'Failed to get the attention item',
    },
  },
  answer: {
    name: 'answer',
    cli: {
      command: ['workflow', 'answer'],
      input: { ref: 'string', choose: 'strings', recommended: 'boolean', text: 'string' },
      usage:
        'Usage: archon workflow answer --ref <ref> [--choose <id>... | --recommended] [--text <text>] [--as <name>] [--json]\n' +
        '       archon workflow answer --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/attention/answer',
      summary: 'Answer an attention queue item by its ref',
      names: { input: 'AnswerAttentionItemBody', result: 'AnswerAttentionItemResponse' },
      failure: 'Failed to answer the attention item',
    },
  },
  withdraw: {
    name: 'withdraw',
    cli: {
      command: ['workflow', 'withdraw'],
      input: { ref: 'string' },
      usage:
        'Usage: archon workflow withdraw --ref <ref> | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: REF_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/attention/withdraw',
      summary: 'Withdraw an ask, or the open waits, a completed run left, by its ref',
      names: { input: 'WithdrawAttentionItemBody', result: 'WithdrawAttentionItemResponse' },
      failure: 'Failed to withdraw the attention item',
    },
  },
  environments: {
    name: 'environments',
    cli: {
      command: ['isolation', 'list'],
      input: {},
      usage: 'Usage: archon isolation list [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/isolation/environments',
      summary: "List every project's active worktrees and the container environments",
      names: {
        input: 'ListIsolationEnvironmentsQuery',
        result: 'ListIsolationEnvironmentsResponse',
      },
      failure: 'Failed to list isolation environments',
    },
  },
  cleanupStale: {
    name: 'cleanupStale',
    cli: {
      command: ['isolation', 'cleanup'],
      input: { days: 'number' },
      selectedBy: 'days',
      usage: 'Usage: archon isolation cleanup --days <n> | --data-file <path|-> [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/isolation/cleanup/stale',
      summary:
        'Remove eligible worktrees inactive for a number of days, and containers created that long ago',
      names: { input: 'CleanupStaleEnvironmentsBody', result: 'CleanupStaleEnvironmentsResponse' },
      failure: 'Failed to clean up stale environments',
    },
  },
  cleanupMerged: {
    name: 'cleanupMerged',
    cli: {
      // The installed cleanup timer runs exactly `isolation cleanup --merged`.
      command: ['isolation', 'cleanup'],
      modeFlag: 'merged',
      input: { includeClosed: 'boolean', releaseGone: 'boolean' },
      usage:
        'Usage: archon isolation cleanup --merged [--include-closed] [--release-gone] [--data-file <path|->] [--json]',
      noProjectScope: INSTALL_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/isolation/cleanup/merged',
      summary:
        "Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote",
      names: { input: 'CleanupMergedWorktreesBody', result: 'CleanupMergedWorktreesResponse' },
      failure: 'Failed to clean up merged worktrees',
    },
  },
} as const satisfies Readonly<Record<string, OperationDeclaration>>;

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
