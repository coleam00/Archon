import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitFailure } from '@archon/git';
import {
  describeIssues,
  isPluginId,
  PLUGIN_MANIFEST_FILE,
  pluginManifestSchema,
  type PluginManifest,
  type WorkflowPackManifest,
} from '@archon/plugin-manifest';
import type { PluginEnvironment } from './common';
import { RELEASE_TAG } from '@archon/plugin-manifest/release';
import { pluginGit } from './git';
import { latestReleaseTag } from './github-release';

export interface PluginRef {
  owner: string;
  repo: string;
  path: string[];
  /** `owner/repo[/path]` */
  id: string;
  tag?: string;
}

/**
 * What a ref resolved to: the commit and the manifest at that commit. A binary plugin's
 * files are release assets, so it always resolves to a tag; a pack may resolve to the
 * default branch head.
 */
export interface ResolvedBinarySource {
  kind: Exclude<PluginManifest['kind'], 'workflow-pack'>;
  tag: string;
  commit: string;
  manifest: Exclude<PluginManifest, WorkflowPackManifest>;
}

interface ManifestRead {
  manifest: PluginManifest;
  /** Read without the operator's sign-in, so the repository is public. */
  readAnonymously: boolean;
}

type ResolvedSource = Pick<ManifestRead, 'readAnonymously'> &
  (
    | ResolvedBinarySource
    | { kind: 'workflow-pack'; tag?: string; commit: string; manifest: WorkflowPackManifest }
  );

function resolved(
  tag: string | undefined,
  commit: string,
  { manifest, readAnonymously }: ManifestRead
): ResolvedSource {
  if (manifest.kind === 'workflow-pack') {
    return {
      kind: manifest.kind,
      ...(tag !== undefined ? { tag } : {}),
      commit,
      manifest,
      readAnonymously,
    };
  }
  if (tag === undefined)
    throw new Error(`${manifest.kind} plugin ${manifest.name} resolved without a tag`);
  return { kind: manifest.kind, tag, commit, manifest, readAnonymously };
}

// Every part becomes a directory under the receipts tree or a URL path segment,
// so `.`/`..` and separators are refused here rather than escaping either.
export function parsePluginRef(input: string): PluginRef {
  const at = input.lastIndexOf('@');
  const tag = at === -1 ? undefined : input.slice(at + 1);
  const [owner = '', repo = '', ...path] = (at === -1 ? input : input.slice(0, at)).split('/');
  const id = [owner, repo, ...path].join('/');
  if (!isPluginId(id) || (tag !== undefined && !RELEASE_TAG.test(tag))) {
    throw new Error(
      `Invalid plugin "${input}". Expected owner/repo[/path][@tag], for example coleam00/Archon/plugins/forge-github`
    );
  }
  return { owner, repo, path, id, tag };
}

/** The git URL of the plugin's repository. */
export function repositoryUrl(
  { owner, repo }: PluginRef,
  { githubUrl = 'https://github.com' }: Pick<PluginEnvironment, 'githubUrl'>
): string {
  return `${githubUrl}/${owner}/${repo}.git`;
}

/** Git commands of the lookup move refs, trees and one small file; a pack fetch gets longer. */
const LOOKUP_TIMEOUT_MS = 60_000;

/**
 * Whether GitHub refuses this repository to a reader without a sign-in: it is private, or it
 * does not exist. Asked only after another read failed, to explain that failure. False means
 * no more than "keep the original error", so a request that fails here hides nothing.
 */
async function needsSignIn(ref: PluginRef, env: PluginEnvironment): Promise<boolean> {
  try {
    const response = await fetch(`${repositoryUrl(ref, env)}/info/refs?service=git-upload-pack`, {
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
    return response.status === 401 || response.status === 404;
  } catch {
    return false;
  }
}

const PACKS_ONLY = 'Only workflow packs install from a private repository';

/** The latest release of the plugin's repository, with the way to name one when there is none. */
async function latestTag(ref: PluginRef, env: PluginEnvironment): Promise<string> {
  const repository = `${ref.owner}/${ref.repo}`;
  try {
    return await latestReleaseTag(repository, env.githubUrl);
  } catch (error) {
    if (await needsSignIn(ref, env))
      throw new Error(`${repository} is missing or private. ${PACKS_ONLY}`, { cause: error });
    throw new Error(`${(error as Error).message}. Name a release tag: ${ref.id}@<tag>`, {
      cause: error,
    });
  }
}

async function lsRemote(
  ref: PluginRef,
  patterns: string[],
  env: PluginEnvironment
): Promise<Map<string, string>> {
  const remote = repositoryUrl(ref, env);
  let stdout: string;
  try {
    stdout = await pluginGit(['ls-remote', remote, ...patterns], { timeout: LOOKUP_TIMEOUT_MS });
  } catch (error) {
    const { message } = error as Error;
    // A numeric code means git ran and gave up. It exits alike for a refused sign-in and an
    // unreachable host, so GitHub's own status tells them apart, never git's wording.
    if (
      error instanceof GitFailure &&
      typeof error.code === 'number' &&
      (await needsSignIn(ref, env))
    ) {
      // `list --updates` prints the first line alone, so it holds both the fact and the fix.
      throw new Error(
        `${ref.owner}/${ref.repo} is missing or private, and git has no sign-in here that can read it. Sign in as the user Archon runs as: gh auth login, then gh auth setup-git (in Docker, run both inside the container, or set GH_TOKEN when no GitHub App is configured). To check: git ls-remote ${remote} HEAD\n${message}`,
        { cause: error }
      );
    }
    throw new Error(`Could not read refs of ${remote}: ${message}`, { cause: error });
  }
  return new Map(
    stdout
      .split('\n')
      .filter(Boolean)
      .map(line => {
        const [sha, name] = line.split('\t');
        return [name, sha] as const;
      })
  );
}

async function resolveTagCommit(
  ref: PluginRef,
  tag: string,
  env: PluginEnvironment
): Promise<string> {
  const refs = await lsRemote(ref, [`refs/tags/${tag}`, `refs/tags/${tag}^{}`], env);
  // An annotated tag lists the tag object and its peeled commit; prefer the commit.
  const commit = refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`);
  if (!commit) throw new Error(`${ref.owner}/${ref.repo} has no tag ${tag}`);
  return commit;
}

async function resolveHeadCommit(ref: PluginRef, env: PluginEnvironment): Promise<string> {
  const commit = (await lsRemote(ref, ['HEAD'], env)).get('HEAD');
  if (!commit) throw new Error(`${ref.owner}/${ref.repo} has no default branch`);
  return commit;
}

async function parseManifest(source: string, text: Promise<string>): Promise<PluginManifest> {
  let raw: unknown;
  try {
    raw = JSON.parse(await text);
  } catch (error) {
    // Not only bad JSON: the timeout can also fire while a response body is being read.
    throw new Error(`Could not read ${source}: ${(error as Error).message}`, { cause: error });
  }
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid plugin manifest ${source}: ${describeIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** The text of `file` at `commit`, read with git; undefined when the commit has no such file. */
async function readFileWithGit(
  ref: PluginRef,
  commit: string,
  file: string,
  env: PluginEnvironment
): Promise<string | undefined> {
  const gitDir = await mkdtemp(join(tmpdir(), 'archon-plugin-manifest-'));
  const git = (...args: string[]): Promise<string> =>
    pluginGit(['--git-dir', gitDir, ...args], { timeout: LOOKUP_TIMEOUT_MS });
  try {
    await git('init', '--bare', '-q');
    // A configured remote, because `cat-file` fetches the one file it needs from it: the
    // fetch leaves out every file's contents.
    await git('remote', 'add', 'origin', repositoryUrl(ref, env));
    const fetchTrees = ['fetch', '-q', '--depth', '1', '--no-tags', '--filter=blob:none'];
    await git(...fetchTrees, 'origin', commit);
    if (!(await git('ls-tree', '-z', '--full-tree', commit, '--', file))) return undefined;
    return await git('cat-file', 'blob', `${commit}:${file}`);
  } catch (error) {
    throw new Error(
      `Could not read ${file} of ${ref.owner}/${ref.repo} at commit ${commit}: ${(error as Error).message}`,
      { cause: error }
    );
  } finally {
    await rm(gitDir, { recursive: true, force: true });
  }
}

/**
 * The manifest at `commit`: read without a sign-in first, and only when GitHub answers that
 * there is no such file, which is also its answer for a private repository, with git. What
 * only git can read is treated as private, and then only a workflow pack is accepted.
 */
async function readManifest(
  ref: PluginRef,
  commit: string,
  env: PluginEnvironment
): Promise<ManifestRead> {
  const repository = `${ref.owner}/${ref.repo}`;
  const file = [...ref.path, PLUGIN_MANIFEST_FILE].join('/');
  const rawUrl = env.rawUrl ?? 'https://raw.githubusercontent.com';
  const url = `${rawUrl}/${repository}/${commit}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (response.ok) {
    return { readAnonymously: true, manifest: await parseManifest(url, response.text()) };
  }
  // A rate limit or an outage says nothing about who may read the repository.
  if (response.status !== 404) {
    throw new Error(`Could not read ${url}: it returned ${response.status}`);
  }
  const text = await readFileWithGit(ref, commit, file, env);
  if (text === undefined) {
    throw new Error(`${repository} can be read, but it has no ${file} at commit ${commit}`);
  }
  const manifest = await parseManifest(
    `${file} of ${repository} at commit ${commit}`,
    Promise.resolve(text)
  );
  if (manifest.kind !== 'workflow-pack') {
    throw new Error(
      `${ref.id} is a ${manifest.kind} plugin that cannot be read without a sign-in, so its repository is treated as private. ${PACKS_ONLY}`
    );
  }
  return { readAnonymously: false, manifest };
}

/**
 * Resolve a ref to one commit and its manifest. A named tag is used as given.
 * Without one, the manifest at the default branch head decides: a workflow
 * pack goes on to fetch that ref, and the commit the fetch returns is the one
 * installed; a binary plugin's binaries exist only as release assets, so it moves
 * on to the latest release. `update` already knows the kind from its receipt.
 *
 * Git finds the commit with the operator's sign-in. The manifest is read without one, and
 * with git only when that finds nothing, so a private repository resolves for an operator
 * whose git can read it. `readAnonymously` says which read answered.
 */
export async function resolveSource(
  ref: PluginRef,
  kind: PluginManifest['kind'] | undefined,
  env: PluginEnvironment,
  expectedCommit?: string
): Promise<ResolvedSource> {
  const atTag = async (tag: string): Promise<ResolvedSource> => {
    const commit = await resolveTagCommit(ref, tag, env);
    if (expectedCommit !== undefined && commit !== expectedCommit) {
      throw new Error(`${ref.id}: release resolves to ${commit}, expected ${expectedCommit}`);
    }
    return resolved(tag, commit, await readManifest(ref, commit, env));
  };
  if (ref.tag) return atTag(ref.tag);
  if (kind !== undefined && kind !== 'workflow-pack') return atTag(await latestTag(ref, env));
  const commit = await resolveHeadCommit(ref, env);
  const read = await readManifest(ref, commit, env);
  if (read.manifest.kind !== 'workflow-pack') return atTag(await latestTag(ref, env));
  return resolved(undefined, commit, read);
}
