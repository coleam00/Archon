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

/** Why `--chat-project-id` does not apply to a hold operation. */
const HOLD_SCOPE = 'a hold: its scope is its --project and --item.';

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
      selectedBy: 'ref',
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
  'hold-set': {
    name: 'hold-set',
    cli: {
      command: ['hold', 'set'],
      input: { project: 'string', item: 'string', reason: 'string' },
      usage:
        'Usage: archon hold set [--project <id|name|key> [--item <key>]] [--reason <text>] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/set',
      summary: 'Hold new runs on the install, a project or an item',
      names: { input: 'SetHoldBody', result: 'SetHoldResponse' },
      failure: 'Failed to set the hold',
    },
  },
  'hold-allow': {
    name: 'hold-allow',
    cli: {
      command: ['hold', 'allow'],
      input: { project: 'string', item: 'string', reason: 'string' },
      usage:
        'Usage: archon hold allow --project <id|name|key> [--item <key>] [--reason <text>] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/allow',
      summary: 'Allow a project or an item through every broader hold that keeps it',
      names: { input: 'AllowHoldBody', result: 'AllowHoldResponse' },
      failure: 'Failed to allow through the hold',
    },
  },
  'hold-lift': {
    name: 'hold-lift',
    cli: {
      command: ['hold', 'lift'],
      input: { project: 'string', item: 'string' },
      usage:
        'Usage: archon hold lift [--project <id|name|key> [--item <key>]] | --data-file <path|-> [--as <name>] [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'post',
      path: '/api/holds/lift',
      summary: 'Lift the hold, or the allows, set on the install, a project or an item',
      names: { input: 'LiftHoldBody', result: 'LiftHoldResponse' },
      failure: 'Failed to lift the hold',
    },
  },
  'hold-list': {
    name: 'hold-list',
    cli: {
      command: ['hold', 'list'],
      input: {},
      usage: 'Usage: archon hold list [--json]',
      noProjectScope: HOLD_SCOPE,
    },
    http: {
      method: 'get',
      path: '/api/holds',
      summary: 'Every hold on the install, a project or an item, and every allow through one',
      names: { input: 'ListHoldsQuery', result: 'Holds' },
      failure: 'Failed to read the holds',
    },
  },
} as const satisfies Readonly<Record<string, OperationDeclaration>>;

export type OperatorDeclarations = typeof operatorDeclarations;
export type OperatorOperationName = keyof OperatorDeclarations;
