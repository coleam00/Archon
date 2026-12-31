/** The `operatorToken` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const operatorTokenDeclarations = declareOperations({
  operatorTokenCreate: {
    resource: 'operatorToken',
    action: 'create',
    // A token lets whoever holds it act as the operator over HTTP and MCP.
    permission: 'admin',
    readOnly: false,
    deletes: null,
    // The answer is the token itself, so no surface a model reads offers or runs it.
    answersWithSecret: true,
    cli: {
      command: ['operator', 'token', 'create'],
      input: {
        name: {
          kind: 'string',
          required: true,
          value: '<name>',
          description: 'The name every write made with the token records, 1 to 64 characters',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Create a named operator token; the token is shown only in this answer',
      failure: 'Failed to create the operator token',
    },
  },
  operatorTokenList: {
    resource: 'operatorToken',
    action: 'list',
    permission: 'admin',
    readOnly: true,
    cli: { command: ['operator', 'token', 'list'], input: {} },
    http: {
      method: 'get',
      summary: 'List the live operator tokens by id and name, never the tokens themselves',
      failure: 'Failed to list the operator tokens',
    },
  },
  operatorTokenRevoke: {
    resource: 'operatorToken',
    action: 'revoke',
    permission: 'admin',
    readOnly: false,
    deletes: 'The token. Access needs a new one.',
    cli: {
      command: ['operator', 'token', 'revoke'],
      input: {
        id: {
          kind: 'string',
          required: true,
          value: '<id>',
          description: 'The id of the token to revoke, as the token list shows it',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Revoke an operator token; its next request is refused',
      failure: 'Failed to revoke the operator token',
    },
  },
});
