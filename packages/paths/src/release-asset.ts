/** Every `<os>-<arch>` a release can publish an executable for. */
export const RELEASE_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'windows-arm64',
  'windows-x64',
] as const;

export function releaseAsset(executable: string, bunTarget: string): string {
  const platform = RELEASE_PLATFORMS.find(name => bunTarget === `bun-${name}`);
  if (!platform) throw new Error(`Unsupported release target: ${bunTarget}`);
  return `${executable}-${platform}${platform.startsWith('windows-') ? '.exe' : ''}`;
}

/** The Bun compile target a release builds for this machine, as `releaseAsset` takes it. */
export function bunTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  return `bun-${platform === 'win32' ? 'windows' : platform}-${arch}`;
}
