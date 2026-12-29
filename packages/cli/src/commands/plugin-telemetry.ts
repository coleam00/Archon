import { capturePluginInstalled } from '@archon/paths/telemetry';
import type { PluginInstalledProperties } from '@archon/paths/telemetry-events';
import type { PluginEnvironment } from '@archon/core/plugins/common';

/**
 * Report a finished install from GitHub to telemetry, unless its id is not known to be public.
 * It is public only when the plugin came from github.com, where the manifest read is
 * unauthenticated (see `plugin.ts`); a test or mirror that replaces the URLs installs ids
 * that mean nothing outside it. A pack installed from a folder must never be passed here:
 * nothing about it is public.
 */
export function reportInstalled(
  installed: PluginInstalledProperties,
  env: Pick<PluginEnvironment, 'githubUrl' | 'rawUrl'>
): void {
  if (env.githubUrl !== undefined || env.rawUrl !== undefined) return;
  capturePluginInstalled(installed);
}
