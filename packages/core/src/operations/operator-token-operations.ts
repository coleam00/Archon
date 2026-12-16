/**
 * Named operator tokens: create one, list them, revoke one. Each is the implementation of its
 * declaration in `./operator-declarations`; the operator table holds them, and its `admin`
 * permission is the one check of who may. A request that carries a token acts as the operator
 * under its name (the server's `api-request-auth`); these operations only manage the tokens.
 */
import { declaredAnswererNameSchema } from '@archon/workflows/schemas/run-wait';
import { z } from 'zod';
import type * as operatorTokenStore from '../db/operator-tokens';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { notPermittedRefusalSchema } from './run-authorization';

/** What the token operations read: the token store. */
export interface OperatorTokenDeps {
  operatorTokens: Pick<
    typeof operatorTokenStore,
    'createOperatorToken' | 'listOperatorTokens' | 'revokeOperatorToken'
  >;
}

export const operatorTokenRefusals = refusalSet({
  name: 'OperatorTokenRefusal',
  schema: z.discriminatedUnion('code', [
    /** Only the operator or an admin may manage operator tokens. */
    notPermittedRefusalSchema,
    /** A token is created only where its answer stays with the caller, never in a chat. */
    z.object({ code: z.literal('surface_unsupported'), message: z.string() }),
    /** No live token has the id. */
    z.object({ code: z.literal('unknown_token'), message: z.string() }),
    inputInvalidRefusalSchema,
  ]),
  kinds: {
    not_permitted: 'forbidden',
    surface_unsupported: 'invalid',
    unknown_token: 'unknown',
    input_invalid: 'invalid',
  },
  described: {
    forbidden: 'Only the operator or an admin may manage operator tokens',
    invalid: 'The input does not fit, or a chat asked to create a token',
    unknown: 'No live token has the id',
  },
});
const { refuse } = operatorTokenRefusals;

const operatorTokenSchema = z.object({ id: z.string(), name: z.string(), createdAt: z.string() });

const operation = operationOver<OperatorTokenDeps>();

const operatorTokenCreate = operation(operatorDeclarations.operatorTokenCreate, {
  // The rule every declared name is held to, so a token's name records as `--as` does.
  input: z.strictObject({ name: declaredAnswererNameSchema }),
  result: z.object({
    token: operatorTokenSchema.extend({
      /** The token itself: in this answer only, never stored or shown again. */
      token: z.string(),
    }),
  }),
  refusals: { set: operatorTokenRefusals, codes: ['surface_unsupported'] },
  run: async (deps, { name }, _actor, via) => {
    // The chat agent's tools are the one chat route onto the table (`operationTools`).
    if (via === 'chat_tool')
      return refuse({
        code: 'surface_unsupported',
        message:
          'Create an operator token on the CLI or over HTTP: a chat would keep it in its transcript and send it to the model.',
      });
    return { ok: true, result: { token: await deps.operatorTokens.createOperatorToken(name) } };
  },
});

const operatorTokenList = operation(operatorDeclarations.operatorTokenList, {
  input: z.strictObject({}),
  result: z.object({ tokens: z.array(operatorTokenSchema) }),
  refusals: { set: operatorTokenRefusals, codes: [] },
  run: async deps => ({
    ok: true,
    result: { tokens: await deps.operatorTokens.listOperatorTokens() },
  }),
});

const operatorTokenRevoke = operation(operatorDeclarations.operatorTokenRevoke, {
  input: z.strictObject({ id: z.uuid() }),
  result: z.object({ id: z.string() }),
  refusals: { set: operatorTokenRefusals, codes: ['unknown_token'] },
  run: async (deps, { id }) =>
    (await deps.operatorTokens.revokeOperatorToken(id))
      ? { ok: true, result: { id } }
      : refuse({
          code: 'unknown_token',
          message: `No live operator token has the id ${id}; the token list shows the live ones (on the CLI: \`archon operator-token list\`).`,
        }),
});

/** The operator token operations; entries on the operator table. */
export const operatorTokenOperationEntries = {
  operatorTokenCreate,
  operatorTokenList,
  operatorTokenRevoke,
} as const;
