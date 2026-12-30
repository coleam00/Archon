/**
 * How the OAuth grant operations (`operator oauth-grant list`, `revoke`) read as CLI text. The
 * command itself is the operator table's (`./operator-operations`).
 */
import type { oauthGrantOperationEntries } from '@archon/core/operations/oauth-grant-operations';
import type { OperationText } from './operator-operations';

type OAuthGrantEntries = typeof oauthGrantOperationEntries;

/** What each OAuth grant operation prints. */
export const OAUTH_GRANT_OPERATION_TEXT: {
  [Name in keyof OAuthGrantEntries]: OperationText<OAuthGrantEntries[Name]>;
} = {
  oauthGrantList: {
    text: async ({ grants }) =>
      grants.length === 0
        ? 'No OAuth grants.'
        : grants
            .map(
              grant =>
                `${grant.clientName ?? grant.clientId} (${grant.clientId})  for ${grant.userName} (${grant.userId})  scopes ${grant.scopes.join(' ')}  created ${grant.createdAt}  last token ${grant.lastIssuedAt ?? 'never'}`
            )
            .join('\n'),
  },
  oauthGrantRevoke: {
    text: async ({ clientId, userId }) =>
      `Revoked the OAuth grant of ${clientId} for ${userId}; its tokens are refused on their next use.`,
  },
};
