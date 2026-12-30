/**
 * How the operator token operations (`operator token create`, `list`, `revoke`) read as CLI
 * text. The command itself is the operator table's (`./operator-operations`), and so are the
 * commands this text names.
 */
import { operatorDeclarations } from '@archon/core/operations/operator-declarations';
import type { operatorTokenOperationEntries } from '@archon/core/operations/operator-token-operations';
import type { OperationText } from './operator-operations';

type OperatorTokenEntries = typeof operatorTokenOperationEntries;

/** The `archon …` command of an operator token operation, its words from the declaration. */
const commandOf = (name: keyof OperatorTokenEntries): string =>
  `archon ${operatorDeclarations[name].cli.command.join(' ')}`;

/** What each operator token operation prints. */
export const OPERATOR_TOKEN_OPERATION_TEXT: {
  [Name in keyof OperatorTokenEntries]: OperationText<OperatorTokenEntries[Name]>;
} = {
  operatorTokenCreate: {
    text: async ({ token }) =>
      [
        `Created operator token ${token.id} named ${token.name}:`,
        '',
        `  ${token.token}`,
        '',
        'It is shown only now; Archon keeps only its hash. Send it on each HTTP or MCP request as',
        `\`Authorization: Bearer <token>\`, and every write it makes records ${token.name}.`,
        `Revoke it with \`${commandOf('operatorTokenRevoke')} --id ${token.id}\`.`,
      ].join('\n'),
  },
  operatorTokenList: {
    text: async ({ tokens }) =>
      tokens.length === 0
        ? `No operator tokens. Create one with \`${commandOf('operatorTokenCreate')} --name <name>\`.`
        : tokens
            .map(({ id, name, createdAt }) => `${id}  ${name}  created ${createdAt}`)
            .join('\n'),
  },
  operatorTokenRevoke: {
    text: async ({ id }) => `Revoked operator token ${id}; its next request is refused.`,
  },
};
