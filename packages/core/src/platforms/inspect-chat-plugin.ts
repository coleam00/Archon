import { inspectChat, type ChatPluginDescriptor } from '@archon/chat-contract';
import { inspectPlugin } from '../inspect-plugin';

export async function inspectChatPlugin(
  executable: string,
  ...args: string[]
): Promise<ChatPluginDescriptor> {
  return await inspectPlugin({ argv: [executable, ...args] }, inspectChat);
}
