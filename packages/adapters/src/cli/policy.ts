import type { PlatformPolicy } from '@archon/core/platforms/types';

export const cliPolicy = {
  id: 'cli',
  workspaceRetention: 'age-based',
  resultCards: false,
} as const satisfies PlatformPolicy;
