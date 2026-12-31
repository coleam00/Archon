import { CHAT_PLUGIN_PROTOCOL, type ChatPluginDescriptor } from '@archon/chat-contract/descriptor';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin';
import { inspectChatPlugin } from '../platforms/inspect-chat-plugin';
import { descriptor as providerDescriptor } from '../providers/fixtures/process-provider-data';
import { inspectProviderPlugin } from '../providers/inspect-provider-plugin';

const chatDescriptor: ChatPluginDescriptor = {
  protocol: CHAT_PLUGIN_PROTOCOL,
  id: 'fixture',
  displayName: 'Fixture',
  version: '1',
  capabilities: {},
  policy: { workspaceRetention: 'retain' },
};

/** What the tests of `inspectPlugin` need to know about each kind of plugin checked at install. */
export interface PluginKind {
  name: string;
  inspect(executable: string): Promise<unknown>;
  descriptor: { protocol: number | string };
  /** The `initialize` result of a plugin of this kind that advertises `protocol`. */
  reply(protocol: number | string): unknown;
  otherProtocol: number | string;
  label(executable: string): string;
  refusal(executable: string): string;
}

export const chatKind: PluginKind = {
  name: 'chat',
  inspect: executable => inspectChatPlugin(executable),
  descriptor: chatDescriptor,
  reply: protocol => ({ ...chatDescriptor, protocol }),
  otherProtocol: 'archon-chat/2',
  label: executable => `Chat plugin ${executable}`,
  refusal: executable => `Chat plugin ${executable} failed initialize`,
};

export const providerKind: PluginKind = {
  name: 'provider',
  inspect: inspectProviderPlugin,
  descriptor: providerDescriptor,
  reply: protocol => ({
    protocolVersion: 1,
    agentCapabilities: { _meta: { archon: { ...providerDescriptor, protocol } } },
    authMethods: [],
  }),
  otherProtocol: PROVIDER_PLUGIN_PROTOCOL + 1,
  label: executable => `Provider plugin ${executable}`,
  refusal: executable =>
    `Provider plugin ${executable} failed initialize; no provider was installed`,
};

export const pluginKinds = [chatKind, providerKind];
