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
   * Why the install is refused; empty when nothing found here refuses it. A workflow pack's
   * files are not checked, so for a pack this covers the Archon version only.
   */
  problems: string[];
  /** Where an executable plugin installs; absent for a workflow pack. */
  platforms?: ReleasePlatform[];
}

const releaseSchema = z.object({
  tag_name: z.string().min(1),
  assets: z.array(z.object({ name: z.string(), browser_download_url: z.url() })),
});
/** A file as GitHub's API answers with it, by blob or by path. */
export const encodedFileSchema = z.object({
  encoding: z.literal('base64'),
  content: z.string(),
});

interface Lookup {
  repo: string;
  /** The manifest's path in the repository. */
  manifestPath: string;
  archonVersion: string;
  /** GitHub's API; null for what does not exist. Any other failure fails the build. */
  github: (path: string) => Promise<unknown>;
  download: (url: string) => Promise<string>;
}

/** A workflow pack installs from the default branch, any other plugin from the latest release. */
export async function publishedState(
  manifest: PluginManifest,
  lookup: Lookup
): Promise<PublishedState> {
  return manifest.kind === 'workflow-pack'
    ? { problems: versionProblems(manifest, lookup.archonVersion) }
    : releasedState(lookup);
}

function versionProblems(manifest: PluginManifest, archonVersion: string): string[] {
  const range = manifest.compatibility?.archon;
  return acceptsArchon(range, archonVersion)
    ? []
    : [`It accepts Archon ${range}, and the latest release is ${archonVersion}`];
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
  const version = versionProblems(manifest, archonVersion);
  if (manifest.kind === 'workflow-pack') return { problems: version };
  const checksums = assets.find(asset => asset.name === 'checksums.txt');
  const { platforms, problems } = releaseSupport(manifest, {
    repo,
    tag,
    files: new Set(assets.map(asset => asset.name)),
    checksums: checksums && (await download(checksums.browser_download_url)),
  });
  return { platforms, problems: [...version, ...problems] };
}

/** The plugin's manifest at a tag, or why an install could not read it. */
async function manifestAt(
  tag: string,
  { repo, manifestPath, github }: Lookup
): Promise<PluginManifest | string> {
  const path = manifestPath.split('/').map(encodeURIComponent).join('/');
  const found = await github(`/repos/${repo}/contents/${path}?ref=${encodeURIComponent(tag)}`);
  if (found === null) return `Release ${tag} of ${repo} has no ${manifestPath}`;
  // An unexpected answer is GitHub's fault and fails the build; what it holds is the plugin's.
  const { content } = encodedFileSchema.parse(found);
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(content, 'base64').toString('utf8'));
  } catch (error) {
    return `${manifestPath} at ${tag} does not read: ${(error as Error).message}`;
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  return parsed.success
    ? parsed.data
    : `${manifestPath} at ${tag} is invalid: ${describeIssues(parsed.error)}`;
}
