/**
 * `archon plugin check <folder | owner/repo[/path][@tag]>`: whether `archon plugin add` would
 * take the plugin, for its publisher. It runs the installer's own lookups and refusals, so
 * the two cannot disagree. It installs nothing and never starts the plugin's executable, so
 * the handshake an install makes with it is not covered.
 */
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import {
  describeIssues,
  PLUGIN_MANIFEST_FILE,
  pluginCompanionAsset,
  pluginManifestSchema,
  pluginReleaseAsset,
  type PluginManifest,
} from '@archon/plugin-manifest';
import { RELEASE_PLATFORMS } from '@archon/paths/release-asset';
import { writeJsonLine } from '../utils/stdout';
import { checksumFor, githubRelease, releaseHasFile } from '../utils/github-release';
import { acceptsArchon, assertCompatible, type PluginEnvironment } from './plugin-common';
import { assertPackFolder, verifyPublishedPack } from './plugin-pack';
import { parsePluginRef, resolveSource, type PluginRef } from './plugin-source';

export interface PluginCheck {
  /** The plugin id, or the folder that was checked. */
  target: string;
  kind: PluginManifest['kind'];
  name: string;
  /** The published version that was checked; absent for a folder. */
  tag?: string;
  commit?: string;
  /** The `<os>-<arch>` an executable plugin can be installed on; absent for a folder or a pack. */
  platforms?: string[];
  /** Why `archon plugin add` refuses it. */
  problems: string[];
  /** What works today and is likely to surprise the publisher or an operator. */
  warnings: string[];
}

/** A version no release will reach: a range that refuses it has an upper limit. */
const FAR_FUTURE = '999999.0.0';

function versionFindings(
  label: string,
  manifest: PluginManifest,
  archonVersion: string
): Pick<PluginCheck, 'problems' | 'warnings'> {
  const range = manifest.compatibility?.archon;
  const problems: string[] = [];
  try {
    assertCompatible(label, manifest, archonVersion);
  } catch (error) {
    problems.push((error as Error).message);
  }
  return {
    problems,
    warnings: acceptsArchon(range, FAR_FUTURE)
      ? []
      : [
          `compatibility.archon "${range}" has an upper limit: every Archon release past it refuses the plugin until you publish a wider range`,
        ],
  };
}

/** The platforms a release can be installed on, and what stops the others or all of them. */
async function releaseFindings(
  ref: PluginRef,
  tag: string,
  manifest: Exclude<PluginManifest, { kind: 'workflow-pack' }>,
  env: PluginEnvironment
): Promise<Required<Pick<PluginCheck, 'platforms' | 'problems' | 'warnings'>>> {
  const repo = `${ref.owner}/${ref.repo}`;
  const release = githubRelease(repo, tag, env.githubUrl);
  const has = (asset: string): Promise<boolean> => releaseHasFile(repo, tag, asset, env.githubUrl);
  const { executable } = manifest;
  const published = async (asset: string): Promise<string | undefined> =>
    (await has(asset)) ? asset : undefined;
  const executables = await Promise.all(
    RELEASE_PLATFORMS.map(async platform => ({
      platform,
      asset: await published(pluginReleaseAsset(executable, `bun-${platform}`)),
    }))
  );
  if (executables.every(({ asset }) => asset === undefined)) {
    return {
      platforms: [],
      warnings: [],
      problems: [
        `Release ${tag} has no ${executable}-<os>-<arch> file. ${
          ref.tag
            ? 'Publish one for each platform you support'
            : "Without a tag, an install uses the repository's latest release, so that release must hold this plugin's files"
        }`,
      ],
    };
  }
  const checksums = await release.file('checksums.txt');
  if (!checksums)
    return { platforms: [], warnings: [], problems: [`Release ${tag} has no checksums.txt`] };
  const listed = new TextDecoder().decode(checksums);
  /** Why an install refuses this asset, or undefined. The digest itself needs the download. */
  const unlisted = (asset: string): string | undefined => {
    try {
      checksumFor(listed, asset);
      return undefined;
    } catch (error) {
      return `Release ${tag}: ${(error as Error).message}`;
    }
  };
  const platforms: string[] = [];
  const warnings: string[] = [];
  for (const { platform, asset } of executables) {
    if (asset === undefined) continue;
    const refusal = unlisted(asset);
    if (refusal === undefined) platforms.push(platform);
    else warnings.push(refusal);
  }
  const problems: string[] = [];
  if (platforms.length === 0) problems.push(...warnings.splice(0));
  // Every platform installs every companion, so one that is missing stops them all.
  for (const file of manifest.kind === 'provider' ? (manifest.companions ?? []) : []) {
    const asset = pluginCompanionAsset(executable, file);
    const refusal = (await has(asset))
      ? unlisted(asset)
      : `Release ${tag} has no ${asset}, the companion file ${file}`;
    if (refusal !== undefined) problems.push(refusal);
  }
  return { platforms: problems.length > 0 ? [] : platforms, problems, warnings };
}

async function checkPublished(target: string, env: PluginEnvironment): Promise<PluginCheck> {
  const ref = parsePluginRef(target);
  const source = await resolveSource(ref, undefined, env);
  if (source.kind === 'workflow-pack') {
    const { commit, manifest } = await verifyPublishedPack(ref, source.tag, env);
    return {
      target: ref.id,
      kind: manifest.kind,
      name: manifest.name,
      ...(source.tag ? { tag: source.tag } : {}),
      commit,
      ...versionFindings(ref.id, manifest, env.archonVersion),
    };
  }
  const { tag, commit, manifest } = source;
  const version = versionFindings(`${ref.id}@${tag}`, manifest, env.archonVersion);
  const release = await releaseFindings(ref, tag, manifest, env);
  return {
    target: ref.id,
    kind: manifest.kind,
    name: manifest.name,
    tag,
    commit,
    platforms: release.platforms,
    problems: [...version.problems, ...release.problems],
    warnings: [...version.warnings, ...release.warnings],
  };
}

async function checkFolder(folder: string, env: PluginEnvironment): Promise<PluginCheck> {
  const file = join(folder, PLUGIN_MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read ${file}: ${(error as Error).message}`, { cause: error });
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: ${describeIssues(parsed.error)}`);
  const manifest = parsed.data;
  if (manifest.kind === 'workflow-pack') await assertPackFolder(folder, manifest, folder);
  return {
    target: folder,
    kind: manifest.kind,
    name: manifest.name,
    ...versionFindings(folder, manifest, env.archonVersion),
  };
}

/** What the check of a sound plugin leaves to the publisher. */
function nextStep({ kind, commit }: PluginCheck): string {
  if (commit !== undefined)
    return kind === 'workflow-pack'
      ? 'Can be installed.'
      : 'Can be installed on these platforms. The executable was not started: install it once to see that it answers.';
  return kind === 'workflow-pack'
    ? 'The files are sound. Check the workflows with archon validate workflows --workflow-source <folder>, and check it again once it is on GitHub.'
    : 'The manifest is sound. Check it again once the release is on GitHub: archon plugin check <owner/repo[/path]>';
}

/** A folder is named by a path, `.` or `./x` or absolute; anything else is a GitHub plugin. */
const isFolder = (target: string): boolean =>
  /^\.{1,2}(?:[\\/]|$)/.test(target) || isAbsolute(target);

/** Returns the exit code: 1 when an install would be refused. */
export async function checkPlugin(
  target: string,
  env: PluginEnvironment,
  { json = false }: { json?: boolean } = {}
): Promise<number> {
  const check = isFolder(target)
    ? await checkFolder(resolve(env.projectDir, target), env)
    : await checkPublished(target, env);
  const installable = check.problems.length === 0;
  if (json) {
    await writeJsonLine({ installable, ...check });
    return installable ? 0 : 1;
  }
  const version = check.commit ? `  ${check.tag ?? 'default branch'} (commit ${check.commit})` : '';
  console.log(`${check.target}  ${check.kind}  ${check.name}${version}`);
  if (check.platforms?.length) console.log(`  platforms: ${check.platforms.join(', ')}`);
  for (const problem of check.problems) console.log(`  problem: ${problem}`);
  for (const warning of check.warnings) console.log(`  warning: ${warning}`);
  console.log(installable ? nextStep(check) : 'Cannot be installed.');
  return installable ? 0 : 1;
}
