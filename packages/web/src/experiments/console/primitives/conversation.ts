import type { components } from '@/lib/api.generated';
type RawConversation = Pick<
  components['schemas']['Conversation'],
  'id' | 'platform_conversation_id' | 'title' | 'last_activity_at' | 'codebase_id'
>;
/** Conversation summary primitive. Normalized from the server conversation row. */
export interface ConversationSummary {
  /**
   * Platform conversation id (`web-<ts>-<rand>`) — NOT the DB uuid. This is the
   * id the `/api/conversations/:id/messages` and `/api/stream/:id` routes accept.
   */
  id: RawConversation['platform_conversation_id'];
  title: RawConversation['title'];
  lastActivityAt: RawConversation['last_activity_at'];
  /** The project the chat belongs to; null for none. */
  projectId: RawConversation['codebase_id'];
}

export function toConversationSummary(raw: RawConversation): ConversationSummary {
  return {
    id: raw.platform_conversation_id,
    title: raw.title,
    lastActivityAt: raw.last_activity_at,
    projectId: raw.codebase_id,
  };
}
