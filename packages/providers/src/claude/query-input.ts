import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { TurnMessage } from '@archon/provider-contract';

async function readMessage(
  source: AsyncIterator<TurnMessage>
): Promise<{ source: AsyncIterator<TurnMessage>; next: IteratorResult<TurnMessage> }> {
  return { source, next: await source.next() };
}

/**
 * The query's streaming input: the prompt, then each message of the `followUps` sources until
 * the input closes. A message goes at priority 'next', which the CLI reads at the agent's next
 * step; 'now' would interrupt the running tool call, which no source asks for.
 * `client_composed` keeps the CLI from expanding `@path` mentions or running slash
 * commands from text the user did not type.
 */
export function createQueryInput(
  prompt: string,
  resumeSessionId: string | undefined,
  signal: AbortSignal,
  followUps: readonly AsyncIterable<TurnMessage>[]
): {
  messages: AsyncGenerator<SDKUserMessage>;
  admit: () => void;
  close: () => void;
} {
  const admission = Promise.withResolvers<boolean>();
  const closed = Promise.withResolvers<void>();
  const sessionId = resumeSessionId ?? '';
  async function* messages(): AsyncGenerator<SDKUserMessage> {
    if (!(await admission.promise) || signal.aborted) return;
    yield {
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: sessionId,
    };
    const closing = closed.promise.then(() => undefined);
    // One read per source stays pending until it is taken: dropping a read that lost the
    // race would drop the message it later resolves to.
    const reads = new Map<AsyncIterator<TurnMessage>, ReturnType<typeof readMessage>>();
    for (const followUp of followUps) {
      const source = followUp[Symbol.asyncIterator]();
      reads.set(source, readMessage(source));
    }
    while (reads.size > 0) {
      const read = await Promise.race([closing, ...reads.values()]);
      if (read === undefined) break;
      if (read.next.done === true) {
        reads.delete(read.source);
        continue;
      }
      reads.set(read.source, readMessage(read.source));
      const message = read.next.value;
      yield {
        type: 'user',
        message: { role: 'user', content: message.text },
        parent_tool_use_id: null,
        session_id: sessionId,
        priority: 'next',
        client_composed: true,
      };
      // The SDK asks for the next input only after it has written this one to the CLI.
      message.delivered();
    }
    await closed.promise;
  }
  return {
    messages: messages(),
    admit: () => admission.resolve(true),
    close: () => {
      admission.resolve(false);
      closed.resolve();
    },
  };
}
