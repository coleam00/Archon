/**
 * The node-session operation: delete a workflow's persisted per-node provider sessions
 * (`persist_session`), in one scope or in every scope, so its nodes start fresh. It is the
 * implementation of its declaration in `./operator-declarations`.
 *
 * A `persist_session` scope is the id of the conversation the runs started from, so who may
 * reset one is who may reach that conversation (`conversationVisibilityOf`); every scope at
 * once reaches every user's conversations, so only a caller who may reach them all may reset
 * it. An item scope (`item:<item-id>`, a `context: same` node's) names no conversation, so
 * only such a caller may reset it too.
 */
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { isConversationVisible } from '../db/conversation-visibility';
import type { Conversation } from '../types';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';
import { conversationVisibilityOf, notPermittedRefusalSchema } from './run-authorization';

export interface NodeSessionDeps {
  nodeSessions: {
    store: Pick<IWorkflowStore, 'deleteWorkflowNodeSessions'>;
    getConversation(id: string): Promise<Pick<Conversation, 'platform_type' | 'user_id'> | null>;
    /** Whether the install has distinct users, whose web and CLI conversations are private. */
    distinctUsers(): boolean;
  };
}

const target = {
  workflow: z.string().min(1).describe('The workflow whose persisted sessions to delete'),
  node: z.string().min(1).optional().describe("Only this node's sessions"),
};

/** One scope, or every scope said explicitly: a dropped scope never widens to all of them. */
export const nodeSessionResetInputSchema = z.union(
  [
    z.strictObject({
      ...target,
      scope: z
        .string()
        .min(1)
        .describe(
          'The scope to delete them in: a conversation id, or "item:" followed by the item id for a context: same node'
        ),
    }),
    z.strictObject({
      ...target,
      allScopes: z.literal(true).describe('Instead of scope: delete them in every scope'),
    }),
  ],
  { error: 'Name one scope with scope, or every scope with allScopes: true.' }
);

export const nodeSessionResetResultSchema = z.object({
  workflow: z.string(),
  /** The scope the sessions were deleted in; null for every scope. */
  scope: z.string().nullable(),
  /** The node whose sessions were deleted; null for every node. */
  node: z.string().nullable(),
  deleted: z.number().int(),
});

export const nodeSessionResetRefusalSchema = z.discriminatedUnion('code', [
  notPermittedRefusalSchema,
  /** No conversation the caller may reach has the scope's id. */
  z.object({ code: z.literal('unknown_scope'), message: z.string() }),
  inputInvalidRefusalSchema,
]);
export type NodeSessionResetRefusal = z.infer<typeof nodeSessionResetRefusalSchema>;

const nodeSessionResetRefusals = refusalSet({
  name: 'NodeSessionResetRefusal',
  schema: nodeSessionResetRefusalSchema,
  kinds: { not_permitted: 'forbidden', unknown_scope: 'unknown', input_invalid: 'invalid' },
  described: {
    unknown: 'No conversation the caller may reach has the scope as its id',
    forbidden:
      'The caller is not signed in, or asked for every scope while conversations are private',
    invalid: 'The input names neither one scope nor every scope',
  },
});

const { refuse } = nodeSessionResetRefusals;

const nodeSessionReset = operationOver<NodeSessionDeps>()(operatorDeclarations.nodeSessionReset, {
  input: nodeSessionResetInputSchema,
  result: nodeSessionResetResultSchema,
  refusals: { set: nodeSessionResetRefusals, codes: ['not_permitted', 'unknown_scope'] },
  run: async ({ nodeSessions }, input, actor) => {
    const visibility = conversationVisibilityOf(actor, nodeSessions.distinctUsers());
    if (visibility === undefined)
      return refuse({
        code: 'not_permitted',
        message:
          "Sign in to reset a conversation's sessions: on this install, conversations belong to the users who started them.",
      });
    const scope = 'scope' in input ? input.scope : undefined;
    if (visibility.kind === 'owner') {
      if (scope === undefined)
        return refuse({
          code: 'not_permitted',
          message:
            "Resetting sessions in every scope is not available while conversations are private, as it reaches other users' conversations. Name one conversation with scope.",
        });
      // A conversation the caller may not reach reads as missing, as on every conversation
      // route: its id is guessable, so a refusal must not say that it exists.
      const conversation = await nodeSessions.getConversation(scope);
      if (conversation === null || !isConversationVisible(conversation, visibility))
        return refuse({
          code: 'unknown_scope',
          message: `No conversation you can reach has the id '${scope}'. Name the conversation the runs started from by its id; while conversations are private, an item scope is the operator's to reset.`,
        });
    }
    const { deleted } = await nodeSessions.store.deleteWorkflowNodeSessions({
      workflow_name: input.workflow,
      scope_key: scope,
      node_id: input.node,
    });
    return {
      ok: true,
      result: { workflow: input.workflow, scope: scope ?? null, node: input.node ?? null, deleted },
    };
  },
});

/** The node-session operations; each is an entry on the operator table. */
export const nodeSessionOperationEntries = { nodeSessionReset } as const;
