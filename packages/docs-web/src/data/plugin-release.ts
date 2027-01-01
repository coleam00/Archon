/** Whether `archon plugin add <id>` works for a listed plugin, judged at build time. */
import { z } from 'astro/zod';
import { describeIssues, pluginManifestSchema, type PluginManifest } from '@archon/plugin-manifest';
import {
  acceptsArchon,
  assertInstallableTag,
  refusal,
  releaseSupport,
  type ReleasePlatform,
} from '@archon/plugin-manifest/release';

export interface PublishedState {
  /**
   * Why every Archon refuses an install that names no tag; empty when nothing found here does.
   * Another release may still install. A workflow pack's files are not checked, so a pack has none.
   */
  problems: string[];
  /** Why the latest Archon release refuses it, when its range does. Another release may not. */
  latestArchon?: string;
  /** Where an executable plugin installs; absent for a workflow pack. */
  platforms?: ReleasePlatform[];
}

const releaseSchema = z.object({
  tag_name: z.string().min(1),
  assets: z.array(z.object({ name: z.string(), browser_download_url: z.url() })),
});
interface Lookup {
  repo: string;
  /** The manifest's path in the repository. */
  manifestPath: string;
  archonVersion: string;
  /** GitHub's API; null for what does not exist. Any other failure fails the build. */
  github: (path: string) => Promise<unknown>;
  /** A file's text; undefined for one that does not exist. Any other failure fails the build. */
  download: (url: string) => Promise<string | undefined>;
}

/** A workflow pack installs from the default branch, any other plugin from the latest release. */
export async function publishedState(
  manifest: PluginManifest,
  lookup: Lookup
): Promise<PublishedState> {
  return manifest.kind === 'workflow-pack'
    ? { problems: [], ...archonRefusal(manifest, lookup.archonVersion) }
    : releasedState(lookup);
}

/** Why `archon plugin add` on the latest Archon release refuses it, for the site to show. */
export function refusedToday({ latestArchon, problems }: PublishedState): string[] {
  return latestArchon === undefined ? problems : [latestArchon, ...problems];
}

function archonRefusal(
  manifest: PluginManifest,
  archonVersion: string
): Pick<PublishedState, 'latestArchon'> {
  const range = manifest.compatibility?.archon;
  return acceptsArchon(range, archonVersion)
    ? {}
    : { latestArchon: `It accepts Archon ${range}, and the latest release is ${archonVersion}` };
}

async function releasedState(lookup: Lookup): Promise<PublishedState> {
  const { repo, archonVersion, github, download } = lookup;
  const stopped = (problem: string): PublishedState => ({ problems: [problem], platforms: [] });
  const found = await github(`/repos/${repo}/releases/latest`);
  if (found === null) return stopped(`${repo} has no release`);
  const { tag_name: tag, assets } = releaseSchema.parse(found);
  const badTag = refusal(() => {
    assertInstallableTag(repo, tag);
  });
  if (badTag !== undefined) return stopped(badTag);

  // The install reads the manifest at the release's tag, which can differ from the listed one.
  const manifest = await manifestAt(tag, lookup);
  if (typeof manifest === 'string') return stopped(manifest);
  const version = archonRefusal(manifest, archonVersion);
  if (manifest.kind === 'workflow-pack') return { problems: [], ...version };
  const checksums = assets.find(asset => asset.name === 'checksums.txt');
  const { platforms, problems } = releaseSupport(manifest, {
    repo,
    tag,
    files: new Set(assets.map(asset => asset.name)),
    checksums: checksums && (await download(checksums.browser_download_url)),
  });
  return { platforms, problems, ...version };
}

/**
 * The plugin's manifest at a tag, or why an install could not read it. Read raw, as the install
 * reads it, so whatever a publisher has at that path gets the install's outcome.
 */
async function manifestAt(
  tag: string,
  { repo, manifestPath, download }: Lookup
): Promise<PluginManifest | string> {
  const path = manifestPath.split('/').map(encodeURIComponent).join('/');
  const text = await download(
    `https://raw.githubusercontent.com/${repo}/refs/tags/${encodeURIComponent(tag)}/${path}`
  );
  if (text === undefined) return `Release ${tag} of ${repo} has no ${manifestPath}`;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return `${manifestPath} at ${tag} does not read: ${(error as Error).message}`;
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  return parsed.success
    ? parsed.data
    : `${manifestPath} at ${tag} is invalid: ${describeIssues(parsed.error)}`;
}
