/**
 * What a GitHub release must hold for `archon plugin add` to install a plugin from it, and
 * which Archon versions a manifest accepts. Pure rules: the CLI installs and checks with
 * them, and the docs site, which builds under Node, marks its listings with them.
 */
import lt from 'semver/functions/lt';
import satisfies from 'semver/functions/satisfies';
import valid from 'semver/functions/valid';
import { RELEASE_PLATFORMS } from '@archon/paths/release-asset';
import { pluginCompanionAssets, pluginReleaseAsset, type PluginManifest } from './index';

/** Whether a manifest's `compatibility.archon` range, if it has one, holds this Archon. */
export function acceptsArchon(range: string | null | undefined, archonVersion: string): boolean {
  return !range || satisfies(archonVersion, range);
}

/** A release tag as it may appear in a URL path segment or a plugin ref. */
export const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Whether `tag` names an older version than `than`; false when either is not a full version. */
export function isOlderRelease(tag: string, than: string): boolean {
  return valid(tag) !== null && valid(than) !== null && lt(tag, than);
}

/** Refuse a repository's latest release when its tag cannot be named in an install. */
export function assertInstallableTag(repo: string, tag: string): void {
  if (!RELEASE_TAG.test(tag))
    throw new Error(
      `The latest release of ${repo} has the tag ${tag}, which Archon cannot install from: a tag holds only letters, digits and . _ + -`
    );
}

/**
 * The digest `checksums.txt` lists for `asset`. release.yml writes it with `sha256sum`: a
 * lowercase digest, a space, then a space or `*` (binary mode), then the name; a Windows
 * checkout may end lines with CRLF.
 */
export function checksumFor(checksums: string, asset: string): string {
  for (const line of checksums.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+?)\r?$/.exec(line);
    if (match?.[2] === asset) return match[1];
  }
  throw new Error(`checksums.txt has no entry for ${asset}`);
}

/** The digest of an asset; throws for one the release's `checksums.txt` does not list. */
export type Checksums = (asset: string) => string;

/** Reads a release's `checksums.txt`, given as text. Throws when the release has none. */
export function checksumsOf(repo: string, tag: string, text: string | undefined): Checksums {
  if (text === undefined) throw new Error(`Release ${tag} of ${repo} has no checksums.txt`);
  return asset => {
    try {
      return checksumFor(text, asset);
    } catch (error) {
      throw new Error(`Release ${tag} of ${repo}: ${(error as Error).message}`, { cause: error });
    }
  };
}

export type ReleasePlatform = (typeof RELEASE_PLATFORMS)[number];
type ExecutableManifest = Exclude<PluginManifest, { kind: 'workflow-pack' }>;

/** Each platform's executable, by the asset it is published as. */
const executableAssets = (executable: string): { platform: ReleasePlatform; asset: string }[] =>
  RELEASE_PLATFORMS.map(platform => ({
    platform,
    asset: pluginReleaseAsset(executable, `bun-${platform}`),
  }));

/** Every asset `releaseSupport` asks about, for a caller that must look each one up. */
export function pluginAssets(manifest: ExecutableManifest): string[] {
  return [
    ...executableAssets(manifest.executable).map(({ asset }) => asset),
    ...pluginCompanionAssets(manifest).map(([, asset]) => asset),
  ];
}

export interface ReleaseSupport {
  /** Where the plugin can be installed; empty when something stops every install. */
  platforms: ReleasePlatform[];
  /** What stops every install. */
  problems: string[];
  /** What stops the install on one platform. */
  warnings: string[];
}

/** The message `refuse` throws, or undefined when it does not. */
export function refusal(refuse: () => unknown): string | undefined {
  try {
    refuse();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Where a release's files let the plugin be installed. The digests are not compared, which
 * would need the files themselves.
 */
export function releaseSupport(
  manifest: ExecutableManifest,
  {
    repo,
    tag,
    files,
    checksums,
  }: { repo: string; tag: string; files: ReadonlySet<string>; checksums: string | undefined }
): ReleaseSupport {
  const stopped = (problems: string[], warnings: string[] = []): ReleaseSupport => ({
    platforms: [],
    problems,
    warnings,
  });
  const published = executableAssets(manifest.executable).filter(({ asset }) => files.has(asset));
  if (published.length === 0)
    return stopped([`Release ${tag} of ${repo} has no ${manifest.executable}-<os>-<arch> file`]);

  let digestOf: Checksums;
  try {
    digestOf = checksumsOf(repo, tag, checksums);
  } catch (error) {
    return stopped([(error as Error).message]);
  }
  const unlisted = (asset: string): string | undefined => refusal(() => digestOf(asset));
  // Every platform installs every companion, so one that is missing stops them all.
  const companions = pluginCompanionAssets(manifest).flatMap(([file, asset]) =>
    files.has(asset)
      ? (unlisted(asset) ?? [])
      : `Release ${tag} of ${repo} has no ${asset}, the companion file ${file}`
  );
  const listed = published.filter(({ asset }) => unlisted(asset) === undefined);
  const left = published.flatMap(({ asset }) => unlisted(asset) ?? []);
  if (listed.length === 0) return stopped([...left, ...companions]);
  if (companions.length > 0) return stopped(companions, left);
  return { platforms: listed.map(({ platform }) => platform), problems: [], warnings: left };
}
