import type { ChatPluginDescriptor } from '@archon/chat-contract/descriptor';

export interface PlatformPolicy extends Readonly<ChatPluginDescriptor['policy']> {
  readonly id: string;
  /**
   * Whether conversations on this platform accept terminal `workflow_result` cards.
   * Hosted chat platforms omit this (defaulting to `true`); headless surfaces (`cli`, `api`)
   * declare `false`.
   */
  readonly resultCards?: boolean;
}
