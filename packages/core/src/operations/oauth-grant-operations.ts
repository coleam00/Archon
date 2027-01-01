/**
 * OAuth grants hosted MCP clients hold: list them, revoke one. Each is the implementation of its
 * declaration in `./operator-declarations`; the operator table's `admin` permission is the one
 * check of who may. What a grant is and how one ends is the grant store's (`../db/oauth-grants`).
 */
import { z } from 'zod';
import type * as oauthGrantStore from '../db/oauth-grants';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';

/** What the grant operations read: the grant store. */
export interface OAuthGrantDeps {
  oauthGrants: Pick<typeof oauthGrantStore, 'listOAuthGrants' | 'revokeOAuthGrant'>;
}

export const oauthGrantRefusals = refusalSet({
  name: 'OauthGrantRefusal',
  schema: z.discriminatedUnion('code', [
    notPermittedRefusalSchema,
    z.object({ code: z.literal('unknown_grant'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  byCode: {
    ...notPermittedRefusals,
    unknown_grant: {
      kind: 'unknown',
      meaning: 'The client holds no OAuth grant for the user.',
    },
  },
});
const { refuse } = oauthGrantRefusals;

const grantSchema = z.object({
  userId: z.string(),
  userName: z.string(),
  clientId: z.string(),
  clientName: z.string().nullable(),
  scopes: z.array(z.string()),
  createdAt: z.string(),
  lastIssuedAt: z.string().nullable(),
});

const operation = operationOver<OAuthGrantDeps>();

const oauthGrantList = operation(operatorDeclarations.oauthGrantList, {
  input: z.strictObject({}),
  result: z.object({ grants: z.array(grantSchema) }),
  refusals: { set: oauthGrantRefusals, codes: [] },
  run: async deps => ({ ok: true, result: { grants: await deps.oauthGrants.listOAuthGrants() } }),
});

const oauthGrantRevoke = operation(operatorDeclarations.oauthGrantRevoke, {
  input: z.strictObject({
    clientId: z.string().min(1).describe('The client id of the grant, as the grant list shows it'),
    userId: z.string().min(1).describe('The user id of the grant, as the grant list shows it'),
  }),
  result: z.object({ clientId: z.string(), userId: z.string() }),
  refusals: { set: oauthGrantRefusals, codes: ['unknown_grant'] },
  run: async (deps, grant) =>
    (await deps.oauthGrants.revokeOAuthGrant(grant))
      ? { ok: true, result: grant }
      : refuse({
          code: 'unknown_grant',
          message: `The client ${grant.clientId} holds no OAuth grant for the user ${grant.userId}; the grant list shows the live ones (on the CLI: \`archon ${operatorDeclarations.oauthGrantList.cli.command.join(' ')}\`).`,
        }),
});

/** The OAuth grant operations; entries on the operator table. */
export const oauthGrantOperationEntries = { oauthGrantList, oauthGrantRevoke } as const;
