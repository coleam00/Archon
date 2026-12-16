import type { ConversationLockManager } from '@archon/core';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import type { AttentionNoticeRoute } from '@archon/core/config';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import type { LoadedChatPlugin } from '@archon/core/platforms/chat-plugins';
import { ChatSupervisor, type ChatPluginState } from './supervisor';
import { ChatAttentionDestination } from './attention-destination';
import { ChatPluginPlatform } from './platform';
import { readChatAllowlist, registerChatInbound } from './inbound';
import { subscribeChatRunEvents } from './run-events';
import { RunTriggers } from './run-triggers';

export function createChatHost(
  plugins: readonly LoadedChatPlugin[],
  streaming: Readonly<Record<string, 'stream' | 'batch'>>,
  locks: ConversationLockManager,
  platforms: Map<string, IWorkflowPlatform>,
  activePlatforms: string[],
  operatorDeps: OperatorDeps,
  attention: { routes: readonly AttentionNoticeRoute[]; inlinePlatforms: ReadonlySet<string> } = {
    routes: [],
    inlinePlatforms: new Set(),
  }
): {
  start(): void;
  stop(): Promise<void>;
  attentionDestinations: ChatAttentionDestination[];
} {
  const supervisors = new Map<string, ChatSupervisor>();
  const triggers = new RunTriggers();
  const states = new Map<string, ChatPluginState>();
  for (const plugin of plugins) {
    const { descriptor } = plugin;
    const healthName = `Chat: ${descriptor.id}`;
    let listed: string | undefined;
    const allowlist = readChatAllowlist(descriptor);
    const supervisor = new ChatSupervisor(
      plugin,
      connection => {
        registerChatInbound(
          connection,
          descriptor,
          allowlist,
          platform,
          locks,
          operatorDeps,
          triggers
        );
      },
      state => {
        states.set(descriptor.id, state);
        // While the host runs, health lists each plugin with its state; live is the bare name.
        if (listed !== undefined) activePlatforms.splice(activePlatforms.indexOf(listed), 1);
        listed =
          state === 'stopped'
            ? undefined
            : state === 'live'
              ? healthName
              : `${healthName} (${state})`;
        if (listed !== undefined) activePlatforms.push(listed);
      }
    );
    const platform = new ChatPluginPlatform(descriptor, supervisor, streaming);
    platforms.set(descriptor.id, platform);
    supervisors.set(descriptor.id, supervisor);
  }
  const attentionDestinations = attention.routes.map(
    route =>
      new ChatAttentionDestination(
        route,
        supervisors.get(route.platform),
        () => states.get(route.platform),
        attention.inlinePlatforms
      )
  );
  let unsubscribe: (() => void) | undefined;
  return {
    attentionDestinations,
    start(): void {
      unsubscribe ??= plugins.length
        ? subscribeChatRunEvents(supervisors, triggers)
        : (): void => undefined;
      for (const supervisor of supervisors.values()) supervisor.start();
    },
    async stop(): Promise<void> {
      unsubscribe?.();
      await Promise.all([...supervisors.values()].map(supervisor => supervisor.stop()));
    },
  };
}
