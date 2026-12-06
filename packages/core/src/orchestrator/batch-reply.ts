import type { ProviderEvent } from '@archon/provider-contract';

export type ReplyChunk = Pick<
  Extract<ProviderEvent, { type: 'agent_message_chunk' }>,
  'text' | 'continuesPreviousBlock'
>;

export function shiftReplyChunk(chunks: ReplyChunk[]): void {
  const oldest = chunks.shift();
  const next = chunks[0];
  // Fold the oldest chunk into its continuation, so truncation removes only whole blocks.
  if (oldest && next?.continuesPreviousBlock) {
    chunks[0] = { ...oldest, text: oldest.text + next.text };
  }
}

function replyChunks(chunks: readonly (ReplyChunk | string)[]): ReplyChunk[] {
  return chunks.map(chunk => (typeof chunk === 'string' ? { text: chunk } : chunk));
}

function replyBlocks(chunks: readonly ReplyChunk[]): string[] {
  const assistantMessages: string[] = [];
  for (const chunk of chunks) {
    const previous = assistantMessages.length - 1;
    if (chunk.continuesPreviousBlock && previous >= 0) assistantMessages[previous] += chunk.text;
    else assistantMessages.push(chunk.text);
  }
  return assistantMessages;
}

export function joinReplyBlocks(input: readonly (ReplyChunk | string)[]): string {
  // A blank block drops out with its separator, so the reply holds no bare `---`.
  return replyBlocks(replyChunks(input))
    .filter(block => block.trim() !== '')
    .join('\n\n---\n\n')
    .trim();
}
