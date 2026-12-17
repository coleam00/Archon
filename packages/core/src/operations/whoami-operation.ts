/**
 * `operatorWhoami`: who the caller acts as, which is who every claim, answer and other write
 * it makes records, and the role it acts in, which decides the operations it may use.
 * `answererOf` owns the first rule and `actorRole` the second; this operation only reads them.
 *
 * An operator token's stable identity is its name, not its id: names repeat on purpose, so a
 * token can be rotated under the same name, and the id changes with every rotation. So the
 * answer carries no token id.
 */
import {
  attentionAnswererProofSchema,
  attentionAnswererSchema,
} from '@archon/workflows/schemas/workflow-run';
import { z } from 'zod';
import {
  inputInvalidRefusalSchema,
  operationOver,
  refusalSet,
  type PermissionDeps,
} from './operation';
import { operatorDeclarations } from './operator-declarations';
import { actorRole, actorRoleSchema, answererOf, requireStartActor } from './run-authorization';

const whoamiRefusals = refusalSet({
  name: 'OperatorWhoamiRefusal',
  schema: z.discriminatedUnion('code', [inputInvalidRefusalSchema]),
  kinds: { input_invalid: 'invalid' },
  described: { invalid: 'The input does not fit: it takes nothing' },
});

const operatorWhoami = operationOver<PermissionDeps>()(operatorDeclarations.operatorWhoami, {
  input: z.strictObject({}),
  result: z.object({
    /** Who the caller's writes record; null when the request identifies nobody. */
    by: attentionAnswererSchema.nullable(),
    /** How that name was established, as the writes record it; null for a user or nobody. */
    byProof: attentionAnswererProofSchema.nullable(),
    /** The role the caller acts in; null when the request identifies nobody or its user has none. */
    role: actorRoleSchema.nullable(),
  }),
  refusals: { set: whoamiRefusals, codes: [] },
  // An actor whose user could not be read throws here, as every other operation does.
  run: async (deps, _input, actor) => ({
    ok: true,
    result: {
      ...(answererOf(requireStartActor(actor)) ?? { by: null, byProof: null }),
      role: (await actorRole(actor, deps.roleOf)) ?? null,
    },
  }),
});

export const whoamiOperationEntries = { operatorWhoami } as const;
