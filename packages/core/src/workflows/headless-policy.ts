import type { PlatformPolicy } from '../platforms/types';

export const apiPolicy = {
  id: 'api',
  workspaceRetention: 'age-based',
  resultCards: false,
} as const satisfies PlatformPolicy;
