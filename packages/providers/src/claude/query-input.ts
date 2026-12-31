import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

async function readText(
  texts: AsyncIterator<string>
): Promise<{ texts: AsyncIterator<string>; next: IteratorResult<string> }> {
  return { texts, next: await texts.next() };
}

/**
 * The query's streaming input: the prompt, then each text of the `followUps` sources until
 * the input closes. A text goes at priority 'next', which the CLI reads at the agent's next
 * step; 'now' would interrupt the running tool call, which no source asks for.
 * `client_composed` keeps the CLI from expanding `@path` mentions or running slash
 * commands from text the user did not type.
 */
export function createQueryInput(
  prompt: string,
  resumeSessionId: string | undefined,
  signal: AbortSignal,
  followUps: readonly AsyncIterable<string>[]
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
    // race would drop the text it later resolves to.
    const reads = new Map<AsyncIterator<string>, ReturnType<typeof readText>>();
    for (const source of followUps) {
      const texts = source[Symbol.asyncIterator]();
      reads.set(texts, readText(texts));
    }
    while (reads.size > 0) {
      const read = await Promise.race([closing, ...reads.values()]);
      if (read === undefined) break;
      if (read.next.done === true) {
        reads.delete(read.texts);
        continue;
      }
      reads.set(read.texts, readText(read.texts));
      yield {
        type: 'user',
        message: { role: 'user', content: read.next.value },
        parent_tool_use_id: null,
        session_id: sessionId,
        priority: 'next',
        client_composed: true,
      };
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
