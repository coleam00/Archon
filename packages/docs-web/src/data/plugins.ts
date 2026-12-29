import { z } from 'astro/zod';
import {
  PLUGIN_MANIFEST_FILE,
  isPluginPathSegment,
  pluginManifestSchema,
  type PluginManifest,
} from '@archon/plugin-manifest';
import { publishedState, type PublishedState } from './plugin-release';
import { fetchInstallCounts } from './plugin-installs';
import denylist from '../../plugin-denylist.json';
import officialList from '../../plugin-official.json';
import site from '../../package.json';

const repositorySchema = z.object({
  full_name: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
  default_branch: z.string().min(1),
  archived: z.boolean(),
  // Repository signals shown in the catalog. Required: a response without them fails the
  // build rather than publishing a guessed value.
  stargazers_count: z.number().int().nonnegative(),
  pushed_at: z.iso.datetime(),
});
// A lookup by name also returns private repositories the token can read; the search does not.
const namedRepositorySchema = repositorySchema.extend({ private: z.boolean() });
const searchSchema = z.object({
  total_count: z.number(),
  incomplete_results: z.boolean(),
  items: z.array(repositorySchema),
});
const treeSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(
    z.object({ path: z.string(), type: z.string(), mode: z.string(), sha: z.string() })
  ),
});
const commitSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) });
const tagsSchema = z.array(z.object({ name: z.string() }));
const blobSchema = z.object({ encoding: z.literal('base64'), content: z.string() });

export interface DiscoveredPlugin {
  id: string;
  manifest: PluginManifest;
  commit: string;
  archived: boolean;
  /** GitHub stars of the plugin's repository, shared by every plugin in it. */
  stars: number;
  /** Last push to the plugin's repository, as the ISO timestamp GitHub sent. */
  pushedAt: string;
  latestTag: string | null;
  sourceUrl: string;
  readmeUrl: string;
  installCommand: string;
  /** Named in `plugin-official.json`: the Archon team publishes or maintains it. */
  official: boolean;
  /** Whether `installCommand` works as of this build, and where. */
  published: PublishedState;
}

export interface ListedPlugin extends DiscoveredPlugin {
  /** Archon installs that added it in the past year; undefined when none did or it is unknown. */
  installs?: number;
}

/** `owner/repo` of a plugin id, which may continue with the plugin's folder. */
const repositoryOf = (id: string): string => id.split('/').slice(0, 2).join('/');

/**
 * `id` in the form two spellings of one plugin share. GitHub ignores case in `owner/repo`,
 * but folders are Git paths: `tools/Review` and `tools/review` are different plugins.
 */
function pluginKey(id: string): string {
  const repo = repositoryOf(id);
  return repo.toLowerCase() + id.slice(repo.length);
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export async function discoverPlugins({
  fetch: request = globalThis.fetch,
  token = process.env.GITHUB_TOKEN,
  deniedRepositories = denylist.repositories,
  officialPlugins = [],
  archonVersion = site.version,
  log = console.warn,
}: {
  fetch?: Fetch;
  token?: string;
  deniedRepositories?: readonly string[];
  officialPlugins?: readonly string[];
  /** The Archon an install is judged for. The site deploys from `main`, so its own version is the latest release. */
  archonVersion?: string;
  log?: (message: string) => void;
} = {}): Promise<DiscoveredPlugin[]> {
  const denied = new Set(deniedRepositories.map(repository => repository.toLowerCase()));
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const officialIds = new Set(officialPlugins.map(pluginKey));
  async function github(
    path: string,
    { emptyRepository = false, mayBeMissing = false } = {}
  ): Promise<unknown> {
    const response = await request(`https://api.github.com${path}`, {
      headers,
      signal: AbortSignal.timeout(30_000),
      // GitHub redirects a renamed repository. Its old name is as gone as a deleted one.
      redirect: mayBeMissing ? 'manual' : 'error',
    });
    // GitHub answers 409 for a commit lookup in a repository with no commits yet.
    if (emptyRepository && response.status === 409) return null;
    if (mayBeMissing && [301, 404].includes(response.status)) return null;
    // Without a token GitHub allows few API requests an hour, so a local build soon gets a 403
    // or 429 that says nothing about the missing token.
    if (!token && (response.status === 403 || response.status === 429)) {
      throw new Error(
        `GitHub ${path}: HTTP ${response.status}. GITHUB_TOKEN is not set, and GitHub limits ` +
          'unauthenticated API requests. Set GITHUB_TOKEN (for example ' +
          'GITHUB_TOKEN=$(gh auth token)) and build again.'
      );
    }
    if (!response.ok) throw new Error(`GitHub ${path}: HTTP ${response.status}`);
    return response.json();
  }

  /** A release file, which GitHub serves without the API or its token. */
  async function download(url: string): Promise<string> {
    const response = await request(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.text();
  }

  const repositories = new Map<string, z.infer<typeof repositorySchema>>();
  for (let page = 1; ; page++) {
    const result = searchSchema.parse(
      await github(
        `/search/repositories?q=topic%3Aarchon-plugin+is%3Apublic+fork%3Atrue&per_page=100&page=${page}`
      )
    );
    if (result.incomplete_results || result.total_count > 1000) {
      throw new Error(
        'GitHub topic search is incomplete; refusing to publish a partial plugin index'
      );
    }
    for (const repository of result.items) repositories.set(repository.full_name, repository);
    if (page * 100 >= result.total_count) break;
  }

  // An official plugin is listed whether or not its repository carries the topic. Such a
  // repository did not ask to be listed, so it contributes its official plugins only.
  const officialOnly = new Set<string>();
  const listed = new Set([...repositories.keys()].map(name => name.toLowerCase()));
  for (const repo of new Set(officialPlugins.map(id => repositoryOf(id).toLowerCase()))) {
    if (listed.has(repo)) continue;
    const found = await github(`/repos/${repo}`, { mayBeMissing: true });
    if (found === null) continue;
    const repository = namedRepositorySchema.parse(found);
    if (repository.private) {
      log(`[plugins] Skipping ${repo}: private repository`);
      continue;
    }
    repositories.set(repository.full_name, repository);
    officialOnly.add(repository.full_name.toLowerCase());
  }

  const plugins: DiscoveredPlugin[] = [];
  for (const repository of repositories.values()) {
    const repo = repository.full_name;
    if (denied.has(repo.toLowerCase())) {
      log(`[plugins] Skipping ${repo}: denylisted repository`);
      continue;
    }
    const head = await github(
      `/repos/${repo}/commits/${encodeURIComponent(repository.default_branch)}`,
      { emptyRepository: true }
    );
    if (head === null) {
      log(`[plugins] Skipping ${repo}: empty repository`);
      continue;
    }
    const { sha: commit } = commitSchema.parse(head);
    const tree = treeSchema.parse(await github(`/repos/${repo}/git/trees/${commit}?recursive=1`));
    if (tree.truncated)
      throw new Error(`GitHub tree for ${repo} is truncated; refusing a partial index`);
    const tags = tagsSchema.parse(await github(`/repos/${repo}/tags?per_page=1`));
    for (const file of tree.tree) {
      if (file.path.split('/').at(-1) !== PLUGIN_MANIFEST_FILE) continue;
      const directory = file.path.slice(0, -PLUGIN_MANIFEST_FILE.length).replace(/\/$/, '');
      const id = directory ? `${repo}/${directory}` : repo;
      const official = officialIds.has(pluginKey(id));
      if (officialOnly.has(repo.toLowerCase()) && !official) continue;
      if (
        file.type !== 'blob' ||
        (file.mode !== '100644' && file.mode !== '100755') ||
        (directory && !directory.split('/').every(isPluginPathSegment))
      ) {
        log(
          `[plugins] Skipping ${repo}/${file.path}: unsupported install path or non-regular manifest`
        );
        continue;
      }
      const blob = blobSchema.parse(await github(`/repos/${repo}/git/blobs/${file.sha}`));
      let manifest: PluginManifest;
      try {
        const value: unknown = JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'));
        manifest = pluginManifestSchema.parse(value);
      } catch (error) {
        log(
          `[plugins] Skipping ${repo}/${file.path}: invalid manifest: ${error instanceof Error ? error.message : String(error)}`
        );
        continue;
      }
      const sourceUrl = `https://github.com/${repo}/tree/${commit}${directory ? `/${directory.split('/').map(encodeURIComponent).join('/')}` : ''}`;
      // The folder matches exactly: one that differs only in case is another plugin's.
      const prefix = directory ? `${directory}/` : '';
      const readme = tree.tree.find(
        entry =>
          entry.type === 'blob' &&
          entry.path.startsWith(prefix) &&
          entry.path.slice(prefix.length).toLowerCase() === 'readme.md'
      );
      plugins.push({
        id,
        manifest,
        commit,
        archived: repository.archived,
        stars: repository.stargazers_count,
        pushedAt: repository.pushed_at,
        latestTag: tags[0]?.name ?? null,
        sourceUrl,
        readmeUrl: readme
          ? `https://github.com/${repo}/blob/${commit}/${readme.path.split('/').map(encodeURIComponent).join('/')}`
          : `${sourceUrl}#readme`,
        installCommand: `archon plugin add ${id}`,
        official,
        published: await publishedState(manifest, {
          repo,
          manifestPath: file.path,
          archonVersion,
          github: path => github(path, { mayBeMissing: true }),
          download,
        }),
      });
    }
  }
  // A stale entry must not stop the daily build, and must not pass unseen either.
  const found = new Set(plugins.map(plugin => pluginKey(plugin.id)));
  for (const id of officialPlugins) {
    if (!found.has(pluginKey(id)))
      log(`[plugins] Official plugin ${id} is not listed: no public repository holds a valid manifest at that id`);
  }
  // Catalog order: the name printed on each card, then id for plugins that share a name.
  return plugins.sort(
    (a, b) => a.manifest.name.localeCompare(b.manifest.name) || a.id.localeCompare(b.id)
  );
}

/** An id is reported as the operator typed it, so spellings of one plugin add up. */
export function withInstalls(
  plugins: readonly DiscoveredPlugin[],
  counts: readonly (readonly [id: string, installs: number])[] = []
): ListedPlugin[] {
  const installs = new Map<string, number>();
  for (const [id, count] of counts) {
    const key = pluginKey(id);
    installs.set(key, (installs.get(key) ?? 0) + count);
  }
  return plugins.map(plugin => ({ ...plugin, installs: installs.get(pluginKey(plugin.id)) }));
}

async function loadPluginIndex(): Promise<ListedPlugin[]> {
  const [plugins, counts] = await Promise.all([
    discoverPlugins({ officialPlugins: officialList.plugins }),
    fetchInstallCounts(),
  ]);
  return withInstalls(plugins, counts);
}

let index: Promise<ListedPlugin[]> | undefined;
export function getPluginIndex(): Promise<ListedPlugin[]> {
  return (index ??= loadPluginIndex());
}
