/** Resume or fork a Codex thread, and tell a thread Codex no longer has from any other refusal. */
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { sessionPreview } from '@archon/provider-contract';
import { JsonRpcError, type AppServerConnection } from './app-server';
import type { ThreadParams } from './login';
import type { ThreadListResponse } from './protocol/v2/ThreadListResponse';
import type { ThreadSourceKind } from './protocol/v2/ThreadSourceKind';
import type { TurnRequest } from './stream';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('provider.codex');
  return cachedLog;
}

/**
 * JSON-RPC "Invalid Request". Codex answers it for a missing thread and for many other
 * faults, so it only permits the question {@link isThreadGone} asks. Any other code does not:
 * -32603 means Codex could not read its store, and its thread list is then empty for a
 * thread that exists.
 */
const INVALID_REQUEST = -32600;

/**
 * Every source: `thread/list` leaves some out by default. The record makes a regenerated
 * union fail the build until listed.
 */
const THREAD_SOURCES: Record<ThreadSourceKind, true> = {
  cli: true,
  vscode: true,
  exec: true,
  appServer: true,
  subAgent: true,
  subAgentReview: true,
  subAgentCompact: true,
  subAgentThreadSpawn: true,
  subAgentOther: true,
  unknown: true,
};

const emptyThreadListSchema: z.ZodType<Pick<ThreadListResponse, 'data' | 'nextCursor'>> = z.object({
  data: z.tuple([]),
  nextCursor: z.null(),
});

/**
 * Whether Codex lists the thread neither as active nor as archived. Anything but two empty
 * lists is no clear answer, and the thread counts as existing.
 */
async function isThreadGone(connection: AppServerConnection, threadId: string): Promise<boolean> {
  try {
    for (const archived of [false, true]) {
      const listed = await connection.request('thread/list', {
        includedThreadIds: [threadId],
        sourceKinds: Object.keys(THREAD_SOURCES) as ThreadSourceKind[],
        modelProviders: [],
        archived,
      });
      if (!emptyThreadListSchema.safeParse(listed).success) return false;
    }
    return true;
  } catch (error) {
    // The refusal that led here is the turn's failure; a failed list only leaves it unexplained.
    getLog().warn(
      { err: error, sessionIdPreview: sessionPreview(threadId) },
      'codex.thread_list_failed'
    );
    return false;
  }
}

/**
 * Resume or fork the thread. Codex's refusal is always what is thrown; when the thread is
 * gone, `onThreadGone` says so first. The list is asked only after a refusal, because Codex
 * lists from an index: a thread whose files were copied into this Codex home is missing from
 * it until a resume or fork has looked for them.
 */
export async function continueThread(
  request: TurnRequest,
  threadId: string,
  threadParams: ThreadParams
): Promise<unknown> {
  const { connection } = request;
  try {
    return await connection.request(request.fork ? 'thread/fork' : 'thread/resume', {
      threadId,
      cwd: request.cwd,
      ...threadParams,
      ...(request.fork?.atTurnId ? { lastTurnId: request.fork.atTurnId } : {}),
      excludeTurns: true,
    });
  } catch (error) {
    if (
      error instanceof JsonRpcError &&
      error.code === INVALID_REQUEST &&
      (await isThreadGone(connection, threadId))
    ) {
      getLog().warn(
        { sessionIdPreview: sessionPreview(threadId) },
        'codex.resume_session_not_found'
      );
      request.onThreadGone();
    }
    throw error;
  }
}
