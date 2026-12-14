import {
  chatSendSchema,
  type ChatPluginDescriptor,
  type ConnectedChat,
} from '@archon/chat-contract';
import type { IPlatformAdapter, MessageMetadata } from '@archon/core';

export class ChatPluginUnavailableError extends Error {
  constructor(id: string) {
    super(`Chat plugin ${id} is unavailable`);
    this.name = 'ChatPluginUnavailableError';
  }
}

export interface ChatConnection {
  request<T>(operation: (connection: ConnectedChat) => Promise<T>): Promise<T>;
}

export class ChatPluginPlatform implements IPlatformAdapter {
  readonly capabilities: IPlatformAdapter['capabilities'];
  readonly sendResultFooter?: IPlatformAdapter['sendResultFooter'];
  readonly formatWorkflowChatCommand?: IPlatformAdapter['formatWorkflowChatCommand'];

  constructor(
    private readonly descriptor: ChatPluginDescriptor,
    private readonly connection: ChatConnection,
    private readonly streaming: Readonly<Record<string, 'stream' | 'batch'>>
  ) {
    this.capabilities = {
      messagePersistence: 'core',
      ...(descriptor.capabilities.canDetachProject ? { canDetachProject: true } : {}),
    };
    if (descriptor.capabilities.resultFooter) {
      this.sendResultFooter = (conversationId, info): Promise<void> =>
        connection.request(chat => chat.resultFooter({ conversationId, ...info }));
    }
    if (descriptor.workflowCommand) {
      // The plugin's prefix spells its chat command; a run operation keeps the CLI spelling.
      const { prefix } = descriptor.workflowCommand;
      this.formatWorkflowChatCommand = (command): string => prefix + command;
    }
  }

  getPlatformType(): string {
    return this.descriptor.id;
  }

  getStreamingMode(): 'stream' | 'batch' {
    return (
      this.streaming[this.descriptor.id] ?? this.descriptor.policy.streaming?.defaultMode ?? 'batch'
    );
  }

  sendMessage(conversationId: string, text: string, metadata?: MessageMetadata): Promise<void> {
    const params = chatSendSchema.parse({ conversationId, text, metadata });
    return this.connection.request(chat => chat.send(params));
  }

  async ensureThread(conversationId: string): Promise<string> {
    return conversationId;
  }

  async start(): Promise<void> {
    return undefined;
  }
  stop(): void {
    return undefined;
  }
}
