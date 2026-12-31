import { inspectChat, type ChatPluginDescriptor } from '@archon/chat-contract';
import { validateCommand } from '@archon/paths/plugin-process';
import { inspectPlugin } from '../inspect-plugin';

export async function inspectChatPlugin(
  executable: string,
  ...args: string[]
): Promise<ChatPluginDescriptor> {
  const label = `Chat plugin ${executable}`;
  const failure = `${label} failed initialize`;
  if (validateCommand(executable)) throw new Error(failure);
  return await inspectPlugin({ argv: [executable, ...args], label, failure }, inspectChat);
}
