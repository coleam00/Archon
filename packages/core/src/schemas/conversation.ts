/**
 * Zod schemas for conversation row types.
 */
import { z } from '@hono/zod-openapi';
import { identityPlatformSchema } from './user';

// Re-export so consumers don't need to import from user.ts directly
export { identityPlatformSchema };
export type { IdentityPlatform } from './user';

// ---------------------------------------------------------------------------
// Conversation
// ---------------------------------------------------------------------------

export const conversationRowSchema = z.object({
  id: z.string(),
  platform_type: z.string(),
  platform_conversation_id: z.string(),
  codebase_id: z.string().nullable(),
  cwd: z.string().nullable(),
  isolation_env_id: z.string().nullable(),
  ai_assistant_type: z.string(),
  title: z.string().nullable(),
  hidden: z.boolean(),
  deleted_at: z.date().nullable(),
  last_activity_at: z.date().nullable(),
  user_id: z.string().nullable(),
  created_at: z.date(),
  updated_at: z.date(),
});

export type Conversation = z.infer<typeof conversationRowSchema>;

export type UpdateConversationInput = Partial<
  Pick<Conversation, 'codebase_id' | 'cwd' | 'isolation_env_id' | 'hidden'>
>;

/** A conversation's checkout binding, which holds only under the project selection it was made for. */
export type ConversationCheckout = Partial<Pick<Conversation, 'cwd' | 'isolation_env_id'>>;

/**
 * One selection of a conversation's project, as a start captures it when it attaches its
 * project: a later selection, of the same project or another, ends the start's right to bind
 * the conversation's checkout.
 */
export interface ProjectSelection {
  readonly project: string;
  readonly generation: number;
}

/** The checkout a conversation holds under a project selection: none under a later one. */
export interface ConversationBinding {
  readonly conversationId: string;
  readonly selection: ProjectSelection;
  readonly isolationEnvId: string | null;
}
