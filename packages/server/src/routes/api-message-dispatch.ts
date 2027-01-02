import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import {
  handleMessage,
  type AttachedFile,
  type ConversationLockManager,
  type HandleMessageContext,
} from '@archon/core';
import type { WebAdapter } from '../adapters/web';
import { removeUploadedFiles } from '../services/message-files';
import { getLog } from './api-route-kit';

/** A multipart field parsed with `all: true` is absent, one entry, or a list of them. */
export function formEntries(raw: string | File | (string | File)[] | undefined): (string | File)[] {
  if (Array.isArray(raw)) return raw;
  return raw === undefined ? [] : [raw];
}

/** What a route hands the dispatch: the message context, less what the dispatch supplies itself. */
export type DispatchContext = Omit<HandleMessageContext, 'operatorDeps'>;

export function createOrchestratorDispatch(
  webAdapter: WebAdapter,
  lockManager: ConversationLockManager,
  operatorDeps: OperatorDeps
) {
  return async function dispatchToOrchestrator(
    conversationId: string,
    message: string,
    extraContext: DispatchContext,
    filesToCleanup?: AttachedFile[]
  ): Promise<{ accepted: boolean; status: string; turnId: string }> {
    const result = await lockManager.acquireLock(conversationId, async (signal, turnId) => {
      // Emit lock:true at handler start so the UI knows processing has begun, and which
      // turn a Stop names. Fire-and-forget: with no SSE stream connected yet, it is buffered.
      webAdapter.emitLockEvent(conversationId, true, turnId);
      try {
        await handleMessage(webAdapter, conversationId, message, {
          ...extraContext,
          operatorDeps,
          abortSignal: signal,
        });
      } catch (error) {
        getLog().error({ err: error, conversationId }, 'handle_message_failed');
      } finally {
        await webAdapter.emitLockEvent(conversationId, false);
        // Clean up uploaded files AFTER handleMessage completes so the AI subprocess
        // has had a chance to read them. Doing this in the HTTP handler's finally block
        // would delete files while the fire-and-forget lock handler is still running.
        if (filesToCleanup) await removeUploadedFiles(filesToCleanup);
      }
    });

    if (result.status === 'queued-conversation' || result.status === 'queued-capacity') {
      // Intentionally fire-and-forget: the lock-acquire signal (locked: true) is sent
      // optimistically so the UI shows a queued state immediately. It is not awaited
      // because we want the HTTP response to return before the SSE write completes.
      // The lock-release signal (locked: false) IS awaited inside the task callback
      // above to guarantee ordering — all tool results and flush must precede the
      // release event on the SSE stream.
      webAdapter.emitLockEvent(conversationId, true);
    }

    return { accepted: true, status: result.status, turnId: result.turnId };
  };
}

export type OrchestratorDispatch = ReturnType<typeof createOrchestratorDispatch>;
