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
  setBaseBranch: {
    name: 'setBaseBranch',
    cli: {
      command: ['project', 'set'],
      input: { project: 'string', baseBranch: 'string', clearBaseBranch: 'boolean' },
      usage:
        'Usage: archon project set --project <id|name> --base-branch <name> | --clear-base-branch [--json]\n' +
        '       archon project set --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/projects/base-branch',
      summary: "Set a registered project's base branch, or let it follow the remote default",
      names: { input: 'SetProjectBaseBranchBody', result: 'SetProjectBaseBranchResponse' },
      failure: "Failed to set the project's base branch",
    },
  },
  removeProject: {
    name: 'removeProject',
    cli: {
      command: ['project', 'remove'],
      input: { project: 'string', force: 'boolean' },
      usage:
        'Usage: archon project remove --project <id|name> [--force] [--json]\n' +
        '       archon project remove --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/projects/remove',
      summary: 'Remove a project: its worktrees, its registration, and its managed clone',
      names: { input: 'RemoveProjectBody', result: 'RemoveProjectResponse' },
      failure: 'Failed to remove the project',
    },
  },
  backup: {
    name: 'backup',
    cli: {
      command: ['home', 'backup'],
      input: { to: 'string', 'inside-home': 'boolean' },
      usage:
        'Usage: archon home backup --to <absolute dir> [--inside-home] [--json]\n' +
        '       archon home backup --data-file <path|-> [--json]',
    },
    http: {
      method: 'post',
      path: '/api/home/backups',
      summary: "Back up the install's database and operator files to a directory",
      names: { input: 'BackupHomeBody', result: 'BackupHomeResponse' },
      failure: 'Failed to back up the install',
    },
  },
  listBackups: {
    name: 'listBackups',
    cli: {
      command: ['home', 'backups'],
      input: { from: 'string' },
      usage:
        'Usage: archon home backups --from <absolute dir> [--json]\n' +
        '       archon home backups --data-file <path|-> [--json]',
    },
    http: {
      method: 'get',
      path: '/api/home/backups',
      summary: 'List the backups of the install in a directory',
      names: { input: 'ListBackupsQuery', result: 'ListBackupsResponse' },
      failure: 'Failed to list the backups',
    },
  },
} as const satisfies Readonly<Record<string, OperationDeclaration>>;

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
