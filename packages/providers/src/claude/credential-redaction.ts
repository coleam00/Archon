import {
  collectCredentialValues,
  redactCredentialValues,
} from '@archon/paths/credential-redaction';
import type { SendQueryOptions } from '../types';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildProviderSubprocessEnv } from '@archon/provider-contract';

export function requestCredentialValues(options: SendQueryOptions | undefined): string[] {
  return collectCredentialValues(buildProviderSubprocessEnv(options), options?.protectedEnvKeys);
}

export async function* redactClaudeEvents(
  events: AsyncIterable<SDKMessage>,
  secrets: readonly string[]
): AsyncGenerator<SDKMessage> {
  for await (const event of events) {
    if (
      event.type === 'assistant' &&
      event.error !== undefined &&
      event.message?.model === '<synthetic>'
    ) {
      yield {
        ...event,
        message: {
          ...event.message,
          content: event.message.content.map(block =>
            block.type === 'text'
              ? { ...block, text: redactCredentialValues(block.text, secrets) }
              : block
          ),
        },
      };
    } else if (
      event.type === 'result' &&
      event.subtype === 'success' &&
      typeof event.result === 'string'
    ) {
      yield { ...event, result: redactCredentialValues(event.result, secrets) };
    } else if (event.type === 'result' && 'errors' in event && Array.isArray(event.errors)) {
      yield { ...event, errors: event.errors.map(text => redactCredentialValues(text, secrets)) };
    } else {
      yield event;
    }
  }
}
