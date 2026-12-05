import { Octokit } from '@octokit/rest';
import { execFileAsync, getCurrentBranch, resolveGitHubHost, toRepoPath } from '@archon/git';
import { ghTokenKeysForHost } from '@archon/paths/github-token-env';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import type { AttentionFacts } from '@archon/workflows/attention-staleness';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { ItemMerge, ItemMergeDegraded } from '@archon/workflows/schemas/item-merge';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { resolveGitHubTokenFromEnv } from '../github-auth/config';

export interface PrCoordinates {
  owner: string;
  repo: string;
  number: number;
  apiBaseUrl: string;
}

export interface PrRestSnapshot {
  headSha: string;
  baseSha: string;
  baseRef: string;
  state: string;
}

export interface AttentionFactsDeps {
  env?: NodeJS.ProcessEnv;
  createOctokit?: (options: { auth: string; baseUrl: string }) => Pick<Octokit, 'rest' | 'graphql'>;
  revParse?: (repoPath: string, ref: string) => Promise<string>;
  currentBranch?: (repoPath: string) => Promise<string | null>;
}

type FactsStore = Pick<IWorkflowStore, 'getCodebase' | 'getWorkflowRun'> &
  Partial<Pick<IWorkflowStore, 'getItemAsk' | 'getItemMerge'>>;

type CodebaseRow = Awaited<ReturnType<IWorkflowStore['getCodebase']>>;

const PR_REST_FACT_KEYS = new Set([
  'pr_head_sha',
  'pr_base_sha',
  'pr_base_ref',
  'pr_state',
  'base_sha',
]);
const PR_THREAD_FACT_KEYS = new Set([
  'open_threads_count',
  'unresolved_threads_count',
  'pr_open_threads_count',
]);
const GIT_REF_PREFIX = 'git_ref:';

function isUnsupportedStoreError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'FileStoreUnsupportedError';
}

function cached<T>(
  passCache: Map<string, Promise<unknown>>,
  key: string,
  load: () => Promise<T>
): Promise<T> {
  const existing = passCache.get(key) as Promise<T> | undefined;
  if (existing !== undefined) return existing;
  const created = load();
  passCache.set(key, created);
  return created;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * The hostname of a URL host or authority: `URL` keeps IPv6 brackets and drops the
 * port, so `[2001:db8::1]:8443` and a split-on-colon `[` never compare equal.
 */
function toHostname(host: string): string | null {
  try {
    return new URL(`https://${host}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** A PR URL is read only when its host is the operator's configured GitHub host. */
function isTrustedHost(hostname: string, trustedHost: string): boolean {
  const host = toHostname(hostname);
  const trusted = toHostname(trustedHost);
  if (host === null || trusted === null) return false;
  return (
    host === trusted ||
    (trusted === 'github.com' && (host === 'www.github.com' || host === 'api.github.com'))
  );
}

function parsePrUrl(
  raw: unknown,
  defaultApiBaseUrl: string,
  trustedHost: string
): PrCoordinates | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (!isTrustedHost(url.hostname, trustedHost)) return null;
    const match = /^\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)(?:\/|$)/.exec(url.pathname);
    if (!match) return null;
    const [, owner, repo, prText] = match;
    return {
      owner,
      repo,
      number: Number(prText),
      apiBaseUrl: defaultApiBaseUrl,
    };
  } catch {
    return null;
  }
}

function parseRepoSlug(
  raw: unknown,
  defaultApiBaseUrl: string,
  trustedHost: string
): { owner: string; repo: string; apiBaseUrl: string } | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const trimmed = raw.trim();
  const plain = /^([^/_\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(trimmed);
  if (plain) return { owner: plain[1], repo: plain[2], apiBaseUrl: defaultApiBaseUrl };
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed);
      if (!isTrustedHost(url.hostname, trustedHost)) return null;
      const parts = url.pathname
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.git$/i, '')
        .split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
      return {
        owner: parts[0],
        repo: parts[1],
        apiBaseUrl: defaultApiBaseUrl,
      };
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/]+@)?([^:/]+):([^/]+)\/([^/]+?)(?:\.git)?$/.exec(trimmed);
  if (!scp) return null;
  const [, host, owner, repo] = scp;
  if (!isTrustedHost(host, trustedHost)) return null;
  return {
    owner,
    repo,
    apiBaseUrl: defaultApiBaseUrl,
  };
}

function parsePrKey(itemKey: string | undefined): number | null {
  if (itemKey === undefined) return null;
  const match = /^(?:pr|pull)-([1-9][0-9]*)$/.exec(itemKey);
  return match ? Number(match[1]) : null;
}

function getCodebaseCached(
  store: FactsStore,
  passCache: Map<string, Promise<unknown>>,
  codebaseId: string | null | undefined
): Promise<CodebaseRow> {
  if (!codebaseId) return Promise.resolve(null);
  return cached(passCache, `codebase:${codebaseId}`, () => store.getCodebase(codebaseId));
}

function getRunCached(
  store: FactsStore,
  passCache: Map<string, Promise<unknown>>,
  runId: string
): Promise<WorkflowRun | null> {
  return cached(passCache, `run:${runId}`, () => store.getWorkflowRun(runId));
}

function getMergeCached(
  store: FactsStore,
  passCache: Map<string, Promise<unknown>>,
  itemId: string | undefined
): Promise<ItemMerge | ItemMergeDegraded | null> {
  if (!itemId || store.getItemMerge === undefined) return Promise.resolve(null);
  const getItemMerge = store.getItemMerge;
  return cached(passCache, `merge:${itemId}`, () =>
    getItemMerge(itemId).catch((error: unknown) => {
      if (isUnsupportedStoreError(error)) return null;
      throw error;
    })
  );
}

function prCoordsFromFacts(
  facts: AttentionFacts,
  defaultApiBaseUrl: string,
  trustedHost: string
): PrCoordinates | null {
  const fromUrl = parsePrUrl(facts.pr_url, defaultApiBaseUrl, trustedHost);
  if (fromUrl) return fromUrl;
  const prNumber = parsePositiveInt(facts.pr_number);
  if (prNumber === null) return null;
  if (typeof facts.pr_owner === 'string' && typeof facts.pr_repo === 'string') {
    return {
      owner: facts.pr_owner,
      repo: facts.pr_repo,
      number: prNumber,
      apiBaseUrl: defaultApiBaseUrl,
    };
  }
  const slug = parseRepoSlug(facts.repo ?? facts.repository, defaultApiBaseUrl, trustedHost);
  return slug ? { ...slug, number: prNumber } : null;
}

function prNumberFromRunInputs(run: WorkflowRun | null): number | null {
  const inputs = run?.metadata.inputs;
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) return null;
  const record = inputs as Record<string, unknown>;
  return parsePositiveInt(record.pr_number ?? record.pr ?? record.pull_request);
}

function prUrlFromRunInputs(
  run: WorkflowRun | null,
  defaultApiBaseUrl: string,
  trustedHost: string
): PrCoordinates | null {
  const inputs = run?.metadata.inputs;
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) return null;
  const record = inputs as Record<string, unknown>;
  return parsePrUrl(record.pr_url ?? record.url, defaultApiBaseUrl, trustedHost);
}

async function resolvePrCoordinates(
  item: AttentionQueueItem,
  ask: StoredItemAsk,
  store: FactsStore,
  passCache: Map<string, Promise<unknown>>,
  defaultApiBaseUrl: string,
  trustedHost: string
): Promise<PrCoordinates | null> {
  const direct = prCoordsFromFacts(ask.ask.facts ?? {}, defaultApiBaseUrl, trustedHost);
  if (direct) return direct;

  const merge = await getMergeCached(store, passCache, item.item?.id);
  const fromMerge =
    merge && !('type' in merge) ? parsePrUrl(merge.change, defaultApiBaseUrl, trustedHost) : null;
  if (fromMerge) return fromMerge;

  const run = await getRunCached(store, passCache, ask.runId);
  const fromRunUrl = prUrlFromRunInputs(run, defaultApiBaseUrl, trustedHost);
  if (fromRunUrl) return fromRunUrl;

  const prNumber =
    parsePositiveInt(ask.ask.facts?.pr_number) ??
    prNumberFromRunInputs(run) ??
    parsePrKey(item.item?.key);
  if (prNumber === null) return null;

  const codebase = await getCodebaseCached(
    store,
    passCache,
    item.project?.codebaseId ?? run?.codebase_id
  );
  const slug =
    parseRepoSlug(codebase?.repository_url, defaultApiBaseUrl, trustedHost) ??
    parseRepoSlug(item.project?.key, defaultApiBaseUrl, trustedHost);
  return slug ? { ...slug, number: prNumber } : null;
}

function resolveGitHubToken(apiBaseUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const hostname = new URL(apiBaseUrl).hostname.toLowerCase();
    if (hostname !== 'api.github.com') {
      const hostKeys = ghTokenKeysForHost(hostname);
      const hostToken = hostKeys.map(key => env[key]).find(value => Boolean(value));
      if (hostToken) return hostToken;
    }
  } catch {
    // Fall back to standard token resolution below.
  }
  return resolveGitHubTokenFromEnv(env);
}

async function fetchPrRestSnapshot(
  octokit: Pick<Octokit, 'rest'>,
  coords: PrCoordinates
): Promise<PrRestSnapshot> {
  const { data } = await octokit.rest.pulls.get({
    owner: coords.owner,
    repo: coords.repo,
    pull_number: coords.number,
  });
  return {
    headSha: data.head.sha,
    baseSha: data.base.sha,
    baseRef: data.base.ref,
    state: data.merged ? 'merged' : data.state,
  };
}

interface ReviewThreadsQueryResponse {
  repository: {
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ isResolved: boolean }>;
      };
    } | null;
  } | null;
}

const REVIEW_THREADS_QUERY = `
  query ($owner: String!, $repo: String!, $pr: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pr) {
        reviewThreads(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { isResolved }
        }
      }
    }
  }
`;

async function fetchUnresolvedThreadsCount(
  octokit: Pick<Octokit, 'graphql'>,
  coords: PrCoordinates
): Promise<number> {
  let unresolved = 0;
  let after: string | null = null;
  for (;;) {
    const response = (await octokit.graphql(REVIEW_THREADS_QUERY, {
      owner: coords.owner,
      repo: coords.repo,
      pr: coords.number,
      after,
    })) as ReviewThreadsQueryResponse;
    const threads = response.repository?.pullRequest?.reviewThreads;
    if (!threads) return unresolved;
    for (const thread of threads.nodes) {
      if (!thread.isResolved) unresolved += 1;
    }
    if (!threads.pageInfo.hasNextPage || !threads.pageInfo.endCursor) return unresolved;
    after = threads.pageInfo.endCursor;
  }
}

function mapPrRestFacts(keys: readonly string[], rest: PrRestSnapshot): AttentionFacts {
  const result: AttentionFacts = {};
  const mapping: ReadonlyArray<[string, string]> = [
    ['pr_head_sha', rest.headSha],
    ['head_sha', rest.headSha],
    ['pr_base_sha', rest.baseSha],
    ['base_sha', rest.baseSha],
    ['pr_base_ref', rest.baseRef],
    ['pr_state', rest.state],
  ];
  for (const [key, value] of mapping) {
    if (keys.includes(key)) result[key] = value;
  }
  return result;
}

function mapPrThreadFacts(keys: readonly string[], threadCount: number): AttentionFacts {
  const result: AttentionFacts = {};
  for (const key of PR_THREAD_FACT_KEYS) {
    if (keys.includes(key)) result[key] = threadCount;
  }
  return result;
}

async function readGitHubPrFacts(
  keys: readonly string[],
  coords: PrCoordinates,
  passCache: Map<string, Promise<unknown>>,
  deps: Required<AttentionFactsDeps>
): Promise<AttentionFacts | null> {
  const token = resolveGitHubToken(coords.apiBaseUrl, deps.env);
  if (!token) return null;

  const needsRest = keys.some(key => PR_REST_FACT_KEYS.has(key) || key === 'head_sha');
  const needsThreads = keys.some(key => PR_THREAD_FACT_KEYS.has(key));
  if (!needsRest && !needsThreads) return null;

  const octokit = deps.createOctokit({ auth: token, baseUrl: coords.apiBaseUrl });
  const cacheBase = `pr:${coords.apiBaseUrl}:${coords.owner}/${coords.repo}#${String(coords.number)}`;
  const [rest, threadCount] = await Promise.all([
    needsRest
      ? cached(passCache, `${cacheBase}:rest`, () => fetchPrRestSnapshot(octokit, coords))
      : null,
    needsThreads
      ? cached(passCache, `${cacheBase}:threads`, () =>
          fetchUnresolvedThreadsCount(octokit, coords)
        )
      : null,
  ]);

  const result: AttentionFacts = {
    ...(rest === null ? {} : mapPrRestFacts(keys, rest)),
    ...(threadCount === null ? {} : mapPrThreadFacts(keys, threadCount)),
  };
  return Object.keys(result).length > 0 ? result : null;
}

async function resolveGitRepoPath(
  item: AttentionQueueItem,
  ask: StoredItemAsk,
  store: FactsStore,
  passCache: Map<string, Promise<unknown>>
): Promise<string | null> {
  const run = await getRunCached(store, passCache, ask.runId);
  if (run?.working_path) return run.working_path;
  const codebase = await getCodebaseCached(
    store,
    passCache,
    item.project?.codebaseId ?? run?.codebase_id
  );
  return codebase?.default_cwd ?? null;
}

function needsGitFactKeys(pauseFacts: AttentionFacts, hasPrCoords: boolean): boolean {
  for (const key of Object.keys(pauseFacts)) {
    if (key === 'git_head_sha' || key === 'git_branch' || key.startsWith(GIT_REF_PREFIX)) {
      return true;
    }
    if (
      (key === 'git_ref_sha' || key === 'branch_head_sha') &&
      typeof pauseFacts.git_ref === 'string'
    ) {
      return true;
    }
    if (key === 'head_sha' && !hasPrCoords) return true;
  }
  return false;
}

async function readExplicitGitRefs(
  pauseFacts: AttentionFacts,
  rev: (ref: string) => Promise<string>
): Promise<AttentionFacts> {
  const result: AttentionFacts = {};
  if (typeof pauseFacts.git_ref === 'string' && pauseFacts.git_ref.trim() !== '') {
    const sha = await rev(pauseFacts.git_ref);
    if ('git_ref_sha' in pauseFacts) result.git_ref_sha = sha;
    if ('branch_head_sha' in pauseFacts) result.branch_head_sha = sha;
  }
  for (const key of Object.keys(pauseFacts)) {
    if (!key.startsWith(GIT_REF_PREFIX)) continue;
    const refName = key.slice(GIT_REF_PREFIX.length);
    if (refName !== '') result[key] = await rev(refName);
  }
  return result;
}

async function readLocalGitFacts(
  pauseFacts: AttentionFacts,
  repoPath: string,
  hasPrCoords: boolean,
  passCache: Map<string, Promise<unknown>>,
  deps: Required<AttentionFactsDeps>
): Promise<AttentionFacts | null> {
  const rev = (ref: string) =>
    cached(passCache, `git-rev:${repoPath}:${ref}`, () => deps.revParse(repoPath, ref));
  const result: AttentionFacts = await readExplicitGitRefs(pauseFacts, rev);

  if ('git_head_sha' in pauseFacts) result.git_head_sha = await rev('HEAD');
  if ('head_sha' in pauseFacts && !hasPrCoords) result.head_sha = await rev('HEAD');
  if ('git_branch' in pauseFacts) {
    const branch = await cached(passCache, `git-branch:${repoPath}`, () =>
      deps.currentBranch(repoPath)
    );
    if (branch !== null) result.git_branch = branch;
    else {
      // `currentBranch` also returns null when the read fails. A detached HEAD still
      // resolves HEAD, so report the missing branch rather than an unchanged fact.
      const detached = await cached(passCache, `git-detached:${repoPath}`, () =>
        deps.revParse(repoPath, 'HEAD').then(
          () => true,
          () => false
        )
      );
      if (detached) result.git_branch = null;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Build a `readCurrentFacts` reader backed by `@octokit/rest` (REST + GraphQL) and `@archon/git`.
 * Returns `null` when no supported coordinates or credentials apply, and lets read/API errors
 * propagate so `attention-staleness.ts` degrades cleanly rather than reporting facts unchanged.
 */
export function createCurrentFactsReader(
  store: FactsStore,
  depsOverrides: AttentionFactsDeps = {}
): (
  item: AttentionQueueItem,
  passCache?: Map<string, Promise<unknown>>
) => Promise<AttentionFacts | null> {
  const deps: Required<AttentionFactsDeps> = {
    env: depsOverrides.env ?? process.env,
    createOctokit:
      depsOverrides.createOctokit ?? (({ auth, baseUrl }) => new Octokit({ auth, baseUrl })),
    revParse:
      depsOverrides.revParse ??
      (async (repoPath, ref) => {
        const { stdout } = await execFileAsync('git', ['-C', repoPath, 'rev-parse', ref], {
          timeout: 10000,
        });
        return stdout.trim();
      }),
    currentBranch:
      depsOverrides.currentBranch ?? (repoPath => getCurrentBranch(toRepoPath(repoPath))),
  };

  return async (item, passCache = new Map()) => {
    if (!item.ref.startsWith('ask:') || store.getItemAsk === undefined) return null;
    const askId = item.ref.slice('ask:'.length);
    if (askId === '') return null;
    const ask = await store.getItemAsk(askId).catch((error: unknown) => {
      if (isUnsupportedStoreError(error)) return null;
      throw error;
    });
    const pauseFacts = ask?.ask.facts;
    if (!ask || !pauseFacts) return null;
    const keys = Object.keys(pauseFacts);
    if (keys.length === 0) return null;

    const githubHost = resolveGitHubHost(deps.env);
    const defaultApiBaseUrl = githubHost.apiBaseUrl;
    const prCoords = await resolvePrCoordinates(
      item,
      ask,
      store,
      passCache,
      defaultApiBaseUrl,
      githubHost.host
    );
    const prFacts = prCoords ? await readGitHubPrFacts(keys, prCoords, passCache, deps) : null;

    let gitFacts: AttentionFacts | null = null;
    if (needsGitFactKeys(pauseFacts, prCoords !== null)) {
      const repoPath = await resolveGitRepoPath(item, ask, store, passCache);
      if (repoPath !== null) {
        gitFacts = await readLocalGitFacts(
          pauseFacts,
          repoPath,
          prCoords !== null,
          passCache,
          deps
        );
      }
    }

    if (prFacts === null && gitFacts === null) return null;
    return { ...prFacts, ...gitFacts };
  };
}
