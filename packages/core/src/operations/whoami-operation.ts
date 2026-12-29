/**
 * `operatorWhoami`: who the caller acts as, which is who every claim, answer and other write
 * it makes records, the role it acts in, which decides the operations it may use, and whether it
 * may administer. `answererOf`, `actorRole` and `adminMay` own those rules; this operation only
 * reads them.
 *
 * A signed-in person is recorded by user id, which a model cannot repeat to them, so the answer
 * also carries `person`: the caller's own name and email from their user row, never anyone
 * else's. Writes keep recording only the id.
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
import {
  actorRole,
  actorRoleSchema,
  adminMay,
  answererOf,
  requireStartActor,
} from './run-authorization';

const whoamiRefusals = refusalSet({
  name: 'OperatorWhoamiRefusal',
  schema: z.discriminatedUnion('code', [inputInvalidRefusalSchema]),
  byCode: {},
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
    /**
     * Whether the caller may use what is for the operator or an admin only, so a client shows
     * those controls without deciding it from `role`.
     */
    mayAdmin: z.boolean(),
    /**
     * The signed-in person the caller acts as, in words to repeat to them: their own name and
     * email from their user row. Absent for an operator and for nobody.
     */
    person: z.object({ name: z.string().nullable(), email: z.string().nullable() }).optional(),
  }),
  refusals: { set: whoamiRefusals, codes: [] },
  // An actor whose user could not be read throws here, as every other operation does.
  run: async (deps, _input, actor) => {
    const known = requireStartActor(actor);
    const row = known.kind === 'user' ? await deps.userOf(known.userId) : null;
    return {
      ok: true,
      result: {
        ...(answererOf(known) ?? { by: null, byProof: null }),
        role: (await actorRole(known, async () => row)) ?? null,
        mayAdmin: await adminMay(known, async () => row),
        ...(row && { person: { name: row.display_name, email: row.email } }),
      },
    };
  },
});

export const whoamiOperationEntries = { operatorWhoami } as const;
