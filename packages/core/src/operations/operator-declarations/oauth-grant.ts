/** The `oauthGrant` operator operations, joined into the one table in `../operator-declarations`. */
import { declareOperations } from '../operation-names';

export const oauthGrantDeclarations = declareOperations({
  oauthGrantList: {
    resource: 'oauthGrant',
    action: 'list',
    // A grant lets a hosted client act as a person over MCP, as a token lets its holder.
    permission: 'admin',
    readOnly: true,
    cli: { command: ['operator', 'oauth-grant', 'list'], input: {} },
    http: {
      method: 'get',
      summary:
        'List the OAuth grants hosted MCP clients hold: who, which client, scopes and times, never a token',
      failure: 'Failed to list the OAuth grants',
    },
  },
  oauthGrantRevoke: {
    resource: 'oauthGrant',
    action: 'revoke',
    permission: 'admin',
    readOnly: false,
    deletes: 'The grant and its tokens. The client needs a new grant.',
    cli: {
      command: ['operator', 'oauth-grant', 'revoke'],
      input: {
        clientId: {
          kind: 'string',
          required: true,
          value: '<client-id>',
          description: 'The client id of the grant, as the grant list shows it',
        },
        userId: {
          kind: 'string',
          required: true,
          value: '<user-id>',
          description: 'The user id of the grant, as the grant list shows it',
        },
      },
    },
    http: {
      method: 'post',
      summary: 'Revoke an OAuth grant; its access and refresh tokens are refused on their next use',
      failure: 'Failed to revoke the OAuth grant',
    },
  },
});
