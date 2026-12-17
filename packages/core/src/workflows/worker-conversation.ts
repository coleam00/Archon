/**
 * The hidden worker conversation a run executes in on a platform that shows a worker's run in
 * its parent conversation (`prepareBackgroundConversation`, today only the web). The server's
 * start delivery creates one for a start that names such a conversation (`startDelivery`).
 */
import * as conversationDb from '../db/conversations';
import type { Codebase } from '../schemas/codebase';
import type { Conversation } from '../types';

export async function createWorkerConversation(
  platformType: string,
  codebase: Pick<Codebase, 'id' | 'default_cwd'>,
  userId: string | undefined
): Promise<Conversation> {
  const platformId = `${platformType}-worker-${String(Date.now())}-${Math.random().toString(36).substring(2, 8)}`;
  // The worker carries the parent's attribution, so "my runs" queries find it.
  const worker = await conversationDb.getOrCreateConversation(
    platformType,
    platformId,
    codebase.id,
    undefined,
    userId
  );
  // The worker's own record, created on the start's project: its checkout is the project's
  // until its run's is bound, and it is hidden.
  await conversationDb.bindConversationCheckout(worker.id, codebase.id, {
    cwd: codebase.default_cwd,
  });
  await conversationDb.updateConversation(worker.id, { hidden: true });
  return worker;
}
