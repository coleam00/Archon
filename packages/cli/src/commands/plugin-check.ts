/**
 * `archon plugin check <folder | owner/repo[/path][@tag]>`: whether `archon plugin add` would
 * take the plugin, for its publisher. It runs the installer's own lookups and refusals, so
 * the two cannot disagree. It installs nothing and never starts the plugin's executable, so
 * the handshake an install makes with it is not covered.
 */
import type { PluginManifest } from '@archon/plugin-manifest';
import {
  acceptsArchon,
  pluginAssets,
  refusal,
  releaseSupport,
  type ReleaseSupport,
} from '@archon/plugin-manifest/release';
import { writeJsonLine } from '../utils/stdout';
import { githubRelease, releaseHasFile } from '@archon/core/plugins/github-release';
import {
  assertCompatible,
  type PluginCommandEnvironment,
  type PluginEnvironment,
} from '@archon/core/plugins/common';
import {
  folderIdentity,
  inTemporaryDirectory,
  readFolderManifest,
  stagePackFolder,
  verifyPublishedPack,
} from '@archon/core/plugins/pack-source';
import { parsePluginRef, resolveSource, type PluginRef } from '@archon/core/plugins/source';
import { targetFolder } from '../utils/plugin-target';
import type { PlainExit } from '../utils/exit-codes';

export interface PluginCheck {
  /** The plugin id, or the folder that was checked. */
  target: string;
  /** The id the pack in a folder installs as; absent for a plugin on GitHub. */
  id?: string;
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

/** Looks up the release's files and says where they let the plugin be installed. */
async function releaseFindings(
  ref: PluginRef,
  tag: string,
  manifest: Exclude<PluginManifest, { kind: 'workflow-pack' }>,
  env: PluginEnvironment
): Promise<ReleaseSupport> {
  const repo = `${ref.owner}/${ref.repo}`;
  const assets = pluginAssets(manifest);
  const [present, checksums] = await Promise.all([
    Promise.all(assets.map(asset => releaseHasFile(repo, tag, asset, env.githubUrl))),
    githubRelease(repo, tag, env.githubUrl).file('checksums.txt'),
  ]);
  const support = releaseSupport(manifest, {
    repo,
    tag,
    files: new Set(assets.filter((_, index) => present[index])),
    checksums: checksums && new TextDecoder().decode(checksums),
  });
  if (support.problems.length === 0 || ref.tag !== undefined) return support;
  return {
    ...support,
    problems: [
      ...support.problems,
      "Without a tag, an install uses the repository's latest release, so that release must hold all of this plugin's files",
    ],
  };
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
  const manifest = await readFolderManifest(folder);
  const identity = folderIdentity(manifest);
  const { problems, warnings } = versionFindings(folder, manifest, env.archonVersion);
  const check = { target: folder, kind: manifest.kind, name: manifest.name, warnings };
  if ('refusal' in identity) return { ...check, problems: [identity.refusal, ...problems] };
  const { id } = await inTemporaryDirectory(staging => stagePackFolder(folder, staging));
  return { ...check, id, problems };
}

/** What the check of a sound plugin leaves to the publisher. */
function nextStep({ id, kind }: PluginCheck): string {
  if (id !== undefined)
    return `Can be installed as ${id}: archon plugin add <folder>. Check its workflows with archon validate workflows --workflow-source <folder>, and check it again once it is on GitHub.`;
  return kind === 'workflow-pack'
    ? 'Can be installed.'
    : 'Can be installed on these platforms. The executable was not started: install it once to see that it answers.';
}

/** Returns the exit code: 1 when an install would be refused. */
export async function checkPlugin(
  target: string,
  env: PluginCommandEnvironment,
  { json = false }: { json?: boolean } = {}
): Promise<PlainExit> {
  const folder = await targetFolder(target, env.projectDir);
  const check =
    folder === undefined ? await checkPublished(target, env) : await checkFolder(folder, env);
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
