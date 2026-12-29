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
  pluginCompanionAssets,
  pluginManifestSchema,
  pluginReleaseAsset,
  type PluginManifest,
} from '@archon/plugin-manifest';
import { RELEASE_PLATFORMS } from '@archon/paths/release-asset';
import { writeJsonLine } from '../utils/stdout';
import { githubRelease, releaseChecksums, releaseHasFile } from '../utils/github-release';
import { acceptsArchon, assertCompatible, type PluginEnvironment } from './plugin-common';
import { verifyPackFolder, verifyPublishedPack } from './plugin-pack';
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
  const refused = refusal(() => {
    assertCompatible(label, manifest, archonVersion);
  });
  return {
    problems: refused === undefined ? [] : [refused],
    warnings: acceptsArchon(range, FAR_FUTURE)
      ? []
      : [
          `compatibility.archon "${range}" has an upper limit: every Archon release past it refuses the plugin until you publish a wider range`,
        ],
  };
}

/** The message `refuse` throws, or undefined when it does not. */
function refusal(refuse: () => unknown): string | undefined {
  try {
    refuse();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** The platforms a release can be installed on, and what stops the others or all of them. */
async function releaseFindings(
  ref: PluginRef,
  tag: string,
  manifest: Exclude<PluginManifest, { kind: 'workflow-pack' }>,
  env: PluginEnvironment
): Promise<Required<Pick<PluginCheck, 'platforms' | 'problems' | 'warnings'>>> {
  const stopped = (...problems: string[]): Awaited<ReturnType<typeof releaseFindings>> => ({
    platforms: [],
    problems,
    warnings: [],
  });
  const repo = `${ref.owner}/${ref.repo}`;
  const has = (asset: string): Promise<boolean> => releaseHasFile(repo, tag, asset, env.githubUrl);
  const executables = RELEASE_PLATFORMS.map(platform => ({
    platform,
    asset: pluginReleaseAsset(manifest.executable, `bun-${platform}`),
  }));
  const present = await Promise.all(executables.map(({ asset }) => has(asset)));
  const published = executables.filter((_, index) => present[index]);
  if (published.length === 0) {
    const fix = ref.tag
      ? 'Publish one for each platform you support'
      : "Without a tag, an install uses the repository's latest release, so that release must hold this plugin's files";
    return stopped(`Release ${tag} has no ${manifest.executable}-<os>-<arch> file. ${fix}`);
  }

  let digestOf: (asset: string) => string;
  try {
    digestOf = await releaseChecksums(githubRelease(repo, tag, env.githubUrl));
  } catch (error) {
    return stopped((error as Error).message);
  }
  // Whether an asset has a digest. Comparing it would need the download.
  const unlisted = (asset: string): string | undefined => refusal(() => digestOf(asset));
  // Every platform installs every companion, so one that is missing stops them all.
  const companions = await Promise.all(
    pluginCompanionAssets(manifest).map(async ([file, asset]) =>
      (await has(asset))
        ? unlisted(asset)
        : `Release ${tag} has no ${asset}, the companion file ${file}`
    )
  );
  const problems = companions.filter(problem => problem !== undefined);
  const platforms = published.filter(({ asset }) => unlisted(asset) === undefined);
  const left = published.flatMap(({ asset }) => unlisted(asset) ?? []);
  if (platforms.length === 0) return stopped(...left, ...problems);
  if (problems.length > 0) return { ...stopped(...problems), warnings: left };
  return { platforms: platforms.map(({ platform }) => platform), problems, warnings: left };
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
  if (manifest.kind === 'workflow-pack') await verifyPackFolder(folder);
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
