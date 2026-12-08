import type { PlatformPolicy } from '@archon/core/platforms/types';
import { apiPolicy } from '@archon/core/workflows/headless-policy';
import { cliPolicy } from './cli/policy';
import { webPolicy } from './web/policy';
import { githubPolicy } from './forge/github/policy';

export const defaultPlatformPolicies: readonly PlatformPolicy[] = [
  cliPolicy,
  webPolicy,
  apiPolicy,
  githubPolicy,
];
