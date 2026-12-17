/**
 * The hidden worker conversation a run executes in on a platform that shows a worker's run in
 * its parent conversation (`prepareBackgroundConversation`, today only the web). Chat's start
 * and the server's start drain both create one here, so a worker is the same wherever the run
 * was started.
 */
import type * as conversationDb from '../db/conversations';
import type { Codebase } from '../schemas/codebase';
import type { Conversation } from '../types';

/** The conversation writes a worker takes: chat passes its `chatWriters`, the server the db's. */
export interface WorkerConversationWriters {
  getOrCreateConversation: typeof conversationDb.getOrCreateConversation;
  bindConversationCheckout: typeof conversationDb.bindConversationCheckout;
  updateConversation: typeof conversationDb.updateConversation;
}

export async function createWorkerConversation(
  writers: WorkerConversationWriters,
  platformType: string,
  codebase: Pick<Codebase, 'id' | 'default_cwd'>,
  userId: string | undefined
): Promise<Conversation> {
  const platformId = `${platformType}-worker-${String(Date.now())}-${Math.random().toString(36).substring(2, 8)}`;
  // The worker carries the parent's attribution, so "my runs" queries find it.
  const worker = await writers.getOrCreateConversation(
    platformType,
    platformId,
    codebase.id,
    undefined,
    userId
  );
  // The worker's own record, created on the start's project: its checkout is the project's
  // until its run's is bound, and it is hidden.
  await writers.bindConversationCheckout(worker.id, codebase.id, { cwd: codebase.default_cwd });
  await writers.updateConversation(worker.id, { hidden: true });
  return worker;
}
