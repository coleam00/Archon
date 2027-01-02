import type { ChatPluginDescriptor } from '@archon/chat-contract';
import { version } from '../package.json';

export const descriptor = {
  protocol: 'archon-chat/1',
  id: 'slack',
  displayName: 'Slack',
  version,
  capabilities: {
    attentionNotices: true,
    canDetachProject: true,
    files: true,
    resultFooter: true,
    runEvents: true,
    stallNotices: true,
  },
  policy: {
    workspaceRetention: 'age-based',
    streaming: { defaultMode: 'batch', envVar: 'SLACK_STREAMING_MODE' },
  },
  allowlist: { envVar: 'SLACK_ALLOWED_USER_IDS' },
} satisfies ChatPluginDescriptor;
