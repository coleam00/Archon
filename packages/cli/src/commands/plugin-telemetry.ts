import { capturePluginInstalled } from '@archon/paths/telemetry';
import type { PluginInstalledProperties } from '@archon/paths/telemetry-events';
import type { PluginEnvironment } from '@archon/core/plugins/common';

/**
 * Report a finished install to telemetry, unless its id is not known to be public. It is
 * public only when the plugin came from github.com and was read there without a sign-in; a
 * test or mirror that replaces the URLs installs ids that mean nothing outside it. A pack from
 * a folder is never read from github.com.
 */
export function reportInstalled(
  { readAnonymously, ...installed }: PluginInstalledProperties & { readAnonymously: boolean },
  env: Pick<PluginEnvironment, 'githubUrl' | 'rawUrl'>
): void {
  if (!readAnonymously || env.githubUrl !== undefined || env.rawUrl !== undefined) return;
  capturePluginInstalled(installed);
}
