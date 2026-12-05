// @archon-test-isolated
import { describe, expect, mock, test } from 'bun:test';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { trackTempRoots } from '@archon/paths/test-utils';
import type { AttentionQueueItem } from '@archon/workflows/attention-queue';
import type { AttentionFacts } from '@archon/workflows/attention-staleness';
import { createStalenessContext } from '@archon/workflows/attention-staleness';
import { createFileWorkflowStore } from '@archon/workflows/file-store';
import type { StoredItemAsk } from '@archon/workflows/schemas/item-ask';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { AttentionFactsDeps } from './attention-facts';
import { createCurrentFactsReader } from './attention-facts';
import { attentionQueueSource, watchSource } from './attention-queue';

const execFileAsync = promisify(execFile);
const roots = trackTempRoots();

function makeAskItem(overrides?: Partial<AttentionQueueItem>): AttentionQueueItem {
  return {
    kind: 'attention',
    ref: 'ask:ask-1',
    project: { key: 'acme/web', codebaseId: 'cb-1', name: 'web' },
    item: { id: 'item-1', key: 'pr-42', projectKey: 'acme/web' },
    priority: false,
    revision: 1,
    labels: {},
    pausedAt: '2026-11-28T01:00:00.000Z',
    message: 'Merge PR?',
    form: 'select',
    options: [{ id: 'merge' }, { id: 'hold' }],
    askedIn: { runId: 'run-1', workflow: 'deliver' },
    ...overrides,
  } as AttentionQueueItem;
}

function makeStoredAsk(
  id: string,
  facts: Record<string, string | number | boolean | null>
): StoredItemAsk {
  return {
    id,
    runId: 'run-1',
    itemId: 'item-1',
    workflowName: 'deliver',
    position: 0,
    openedAt: '2026-11-28T01:00:00.000Z',
    ask: {
      question: 'Merge PR?',
      context: 'ctx',
      options: [
        { id: 'merge', does: 'Merge', cost: 'none' },
        { id: 'hold', does: 'Hold', cost: 'wait' },
      ],
      recommendation: { option: 'merge', why: 'clean' },
      artifacts: [],
      facts,
    },
    closed: null,
  };
}

function makeFakeStore(overrides: Partial<IWorkflowStore> = {}): IWorkflowStore {
  return {
    listAttentionQueueRows: async () => [],
    getWorkflowRun: async () =>
      ({
        id: 'run-1',
        codebase_id: 'cb-1',
        working_path: null,
        metadata: {},
      }) as unknown as WorkflowRun,
    getWorkflowRunForAttention: async () => null,
    getCodebase: async () => ({
      id: 'cb-1',
      name: 'web',
      repository_url: 'https://github.com/acme/web.git',
      default_cwd: '/tmp/nonexistent',
      kind: 'repo',
    }),
    getItem: async () => null,
    getItemPriority: async () => null,
    listEventsForRuns: async () => new Map(),
    getItemAsk: async (id: string) =>
      makeStoredAsk(id, { pr_head_sha: 'old-sha', open_threads_count: 0 }),
    getItemMerge: async () => null,
    getItemRuns: async () => null,
    ...overrides,
  } as unknown as IWorkflowStore;
}

function makePrOctokit() {
  const restGet = mock(async () => ({
    data: {
      head: { sha: 'sha-1' },
      base: { sha: 'base-1', ref: 'dev' },
      state: 'open',
      merged: false,
    },
  }));
  const createOctokit = mock(
    () => ({ rest: { pulls: { get: restGet } }, graphql: mock(async () => ({})) }) as never
  );
  return { restGet, createOctokit };
}

/** Reads facts for an ask whose only PR evidence is `pr_url`; falls back to the item key. */
function readPrUrlFacts(
  prUrl: string,
  env: NodeJS.ProcessEnv,
  createOctokit: AttentionFactsDeps['createOctokit']
): Promise<AttentionFacts | null> {
  const store = makeFakeStore({
    getItemAsk: async id => makeStoredAsk(id, { pr_url: prUrl, pr_state: 'open' }),
  });
  return createCurrentFactsReader(store, { env, createOctokit })(makeAskItem());
}

describe('attentionQueueSource and readCurrentFacts', () => {
  test('watchSource exposes readCurrentFacts from attentionQueueSource for sql and file hosts', async () => {
    const fileRoot = roots(await mkdtemp(join(tmpdir(), 'archon-aq-file-')));
    const fileStore = await createFileWorkflowStore({ root: fileRoot });
    const isolation = { findLatestByCodebaseAndWorkingPath: async () => null };

    const sqlWatch = watchSource(
      attentionQueueSource(
        makeFakeStore({
          listUnfinishedRuns: async () => [],
          getResourceStartRequest: async () => null,
        } as unknown as Partial<IWorkflowStore>) as never,
        isolation
      )
    );
    const fileWatch = watchSource(attentionQueueSource(fileStore, isolation));

    expect(typeof sqlWatch.readCurrentFacts).toBe('function');
    expect(typeof fileWatch.readCurrentFacts).toBe('function');
  });

  test('reads PR head/base/state via REST and paginated unresolved thread count via GraphQL, caching per pass', async () => {
    const restGet = mock(async () => ({
      data: {
        head: { sha: 'new-head-sha' },
        base: { sha: 'new-base-sha', ref: 'main' },
        state: 'open',
        merged: false,
      },
    }));
    const graphql = mock(async (_query: string, vars: { after?: string | null }) => {
      if (!vars.after) {
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                nodes: [{ isResolved: false }, { isResolved: true }],
              },
            },
          },
        };
      }
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: false }],
            },
          },
        },
      };
    });

    const store = makeFakeStore({
      getItemAsk: async id =>
        makeStoredAsk(id, {
          pr_head_sha: 'old-head-sha',
          pr_base_sha: 'old-base-sha',
          pr_base_ref: 'main',
          pr_state: 'open',
          open_threads_count: 0,
        }),
    });
    const readCurrentFacts = createCurrentFactsReader(store, {
      env: { GITHUB_TOKEN: 'ghp_test_token' },
      createOctokit: () => ({ rest: { pulls: { get: restGet } }, graphql }) as never,
    });

    const source = { store, branchOf: async () => null, readCurrentFacts };
    const ctx = createStalenessContext(source);

    const first = await ctx.annotateDetailed(makeAskItem({ ref: 'ask:ask-1' }));
    const second = await ctx.annotateDetailed(makeAskItem({ ref: 'ask:ask-2' }));

    expect(first.degraded).toBe(false);
    expect(first.item.stale).toEqual({
      reasons: [
        'fact_changed:open_threads_count',
        'fact_changed:pr_base_sha',
        'fact_changed:pr_head_sha',
      ],
    });
    expect(second.item.stale).toEqual(first.item.stale);

    // Both asks share acme/web#42 in the same StalenessContext pass -> 1 REST call, 2 paginated GraphQL calls.
    expect(restGet).toHaveBeenCalledTimes(1);
    expect(restGet).toHaveBeenCalledWith({ owner: 'acme', repo: 'web', pull_number: 42 });
    expect(graphql).toHaveBeenCalledTimes(2);
  });

  test('reads PR coordinates from pr_url fact when item key is an issue key, and resolves merged state', async () => {
    const restGet = mock(async () => ({
      data: {
        head: { sha: 'sha-1' },
        base: { sha: 'base-1', ref: 'dev' },
        state: 'closed',
        merged: true,
      },
    }));
    const store = makeFakeStore({
      getItemAsk: async id =>
        makeStoredAsk(id, {
          pr_url: 'https://github.com/org/app/pull/108',
          pr_state: 'open',
        }),
    });
    const readCurrentFacts = createCurrentFactsReader(store, {
      env: { GH_TOKEN: 'gh_test_token' },
      createOctokit: () =>
        ({ rest: { pulls: { get: restGet } }, graphql: mock(async () => ({})) }) as never,
    });

    const facts = await readCurrentFacts(
      makeAskItem({ item: { id: 'item-1', key: 'issue-5', projectKey: 'org/app' } })
    );
    expect(facts).toEqual({ pr_state: 'merged' });
    expect(restGet).toHaveBeenCalledWith({ owner: 'org', repo: 'app', pull_number: 108 });
  });

  test('ignores a pr_url whose host is not the configured GitHub host', async () => {
    const restGet = mock(async () => ({
      data: {
        head: { sha: 'sha-1' },
        base: { sha: 'base-1', ref: 'dev' },
        state: 'open',
        merged: false,
      },
    }));
    const createOctokit = mock(
      () => ({ rest: { pulls: { get: restGet } }, graphql: mock(async () => ({})) }) as never
    );
    const store = makeFakeStore({
      getItemAsk: async id =>
        makeStoredAsk(id, {
          pr_url: 'https://evil.example/org/app/pull/108',
          pr_state: 'open',
        }),
    });
    const readCurrentFacts = createCurrentFactsReader(store, {
      env: { GH_TOKEN: 'gh_test_token' },
      createOctokit,
    });

    const facts = await readCurrentFacts(makeAskItem());
    expect(facts).toEqual({ pr_state: 'open' });
    expect(createOctokit).toHaveBeenCalledWith({
      auth: 'gh_test_token',
      baseUrl: 'https://api.github.com',
    });
    expect(restGet).toHaveBeenCalledWith({ owner: 'acme', repo: 'web', pull_number: 42 });
  });

  test('reads a pr_url on the configured GitHub Enterprise host', async () => {
    const restGet = mock(async () => ({
      data: {
        head: { sha: 'sha-1' },
        base: { sha: 'base-1', ref: 'dev' },
        state: 'open',
        merged: false,
      },
    }));
    const createOctokit = mock(
      () => ({ rest: { pulls: { get: restGet } }, graphql: mock(async () => ({})) }) as never
    );
    const store = makeFakeStore({
      getItemAsk: async id =>
        makeStoredAsk(id, {
          pr_url: 'http://github.example.com/org/app/pull/108',
          pr_state: 'open',
        }),
    });
    const readCurrentFacts = createCurrentFactsReader(store, {
      env: {
        GITHUB_URL: 'https://github.example.com:8443',
        GITHUB_TOKEN: 'gh_test_token',
      },
      createOctokit,
    });

    const facts = await readCurrentFacts(makeAskItem());
    expect(facts).toEqual({ pr_state: 'open' });
    expect(createOctokit).toHaveBeenCalledWith({
      auth: 'gh_test_token',
      baseUrl: 'https://github.example.com:8443/api/v3',
    });
  });

  test('matches an IPv6 GitHub host by hostname, not by splitting on colons', async () => {
    const { restGet, createOctokit } = makePrOctokit();
    const env = { GITHUB_URL: 'https://[2001:db8::1]:8443', GH_ENTERPRISE_TOKEN: 'gh_test_token' };

    expect(
      await readPrUrlFacts('https://[2001:db8::1]:8443/org/app/pull/108', env, createOctokit)
    ).toEqual({ pr_state: 'open' });
    expect(restGet).toHaveBeenLastCalledWith({ owner: 'org', repo: 'app', pull_number: 108 });
    expect(createOctokit).toHaveBeenLastCalledWith({
      auth: 'gh_test_token',
      baseUrl: 'https://[2001:db8::1]:8443/api/v3',
    });

    // A different IPv6 host must not collapse to the configured one via its leading '['.
    expect(
      await readPrUrlFacts('https://[2001:db8::2]/org/app/pull/108', env, createOctokit)
    ).toEqual({ pr_state: 'open' });
    expect(restGet).toHaveBeenLastCalledWith({ owner: 'acme', repo: 'web', pull_number: 42 });
  });

  test('matches an IPv4 host with a port on the configured host and the PR URL', async () => {
    const { restGet, createOctokit } = makePrOctokit();
    const env = {
      GITHUB_URL: 'https://10.0.0.5:8443',
      GH_ENTERPRISE_TOKEN: 'gh_test_token',
    };

    expect(
      await readPrUrlFacts('https://10.0.0.5:8443/org/app/pull/108', env, createOctokit)
    ).toEqual({ pr_state: 'open' });
    expect(restGet).toHaveBeenCalledWith({ owner: 'org', repo: 'app', pull_number: 108 });
    expect(createOctokit).toHaveBeenCalledWith({
      auth: 'gh_test_token',
      baseUrl: 'https://10.0.0.5:8443/api/v3',
    });
  });

  test('accepts the github.com www/api aliases only for github.com', async () => {
    for (const host of ['www.github.com', 'api.github.com']) {
      const { restGet, createOctokit } = makePrOctokit();
      const env = { GH_TOKEN: 'gh_test_token' };
      expect(await readPrUrlFacts(`https://${host}/org/app/pull/108`, env, createOctokit)).toEqual({
        pr_state: 'open',
      });
      expect(restGet).toHaveBeenCalledWith({ owner: 'org', repo: 'app', pull_number: 108 });
    }

    const { restGet: ghesRestGet, createOctokit: ghesOctokit } = makePrOctokit();
    const env = { GITHUB_URL: 'https://github.example.com', GITHUB_TOKEN: 'gh_test_token' };
    expect(
      await readPrUrlFacts('https://www.github.com/org/app/pull/108', env, ghesOctokit)
    ).toEqual({ pr_state: 'open' });
    expect(ghesRestGet).toHaveBeenCalledWith({ owner: 'acme', repo: 'web', pull_number: 42 });
  });

  test('returns null cleanly when no GitHub token or supported coordinates exist', async () => {
    const store = makeFakeStore();
    const withoutToken = createCurrentFactsReader(store, { env: {} });
    expect(await withoutToken(makeAskItem())).toBeNull();

    const nonPrStore = makeFakeStore({
      getItemAsk: async id => makeStoredAsk(id, { custom_key: 'abc' }),
    });
    const withoutCoords = createCurrentFactsReader(nonPrStore, {
      env: { GITHUB_TOKEN: 'ghp_test_token' },
    });
    expect(
      await withoutCoords(makeAskItem({ item: { id: 'i', key: 'issue-1', projectKey: '_cwd/x' } }))
    ).toBeNull();
  });

  test('lets GitHub API errors propagate so attention-staleness degrades cleanly', async () => {
    const store = makeFakeStore();
    const readCurrentFacts = createCurrentFactsReader(store, {
      env: { GITHUB_TOKEN: 'ghp_test_token' },
      createOctokit: () =>
        ({
          rest: {
            pulls: {
              get: async () => {
                throw new Error('503 Service Unavailable');
              },
            },
          },
          graphql: async () => ({}),
        }) as never,
    });

    const ctx = createStalenessContext({ store, branchOf: async () => null, readCurrentFacts });
    const result = await ctx.annotateDetailed(makeAskItem(), {
      previousStale: { reasons: ['fact_changed:pr_head_sha'] },
    });
    expect(result.degraded).toBe(true);
    expect(result.item.stale).toEqual({ reasons: ['fact_changed:pr_head_sha'] });
  });

  test('reads local git HEAD and branch ref facts from a real git repository', async () => {
    const repoDir = roots(await mkdtemp(join(tmpdir(), 'archon-aq-git-')));
    await execFileAsync('git', ['init', '-b', 'main', repoDir]);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test User']);
    await writeFile(join(repoDir, 'README.md'), 'hello\n');
    await execFileAsync('git', ['-C', repoDir, 'add', 'README.md']);
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    const { stdout: headOut } = await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD']);
    const headSha = headOut.trim();

    const store = makeFakeStore({
      getWorkflowRun: async () =>
        ({
          id: 'run-1',
          codebase_id: null,
          working_path: repoDir,
          metadata: {},
        }) as unknown as WorkflowRun,
      getItemAsk: async id =>
        makeStoredAsk(id, {
          git_head_sha: '0000000000000000000000000000000000000000',
          git_branch: 'other',
          'git_ref:refs/heads/main': '0000000000000000000000000000000000000000',
        }),
    });

    const readCurrentFacts = createCurrentFactsReader(store, { env: {} });
    const facts = await readCurrentFacts(makeAskItem());
    expect(facts).toEqual({
      git_head_sha: headSha,
      git_branch: 'main',
      'git_ref:refs/heads/main': headSha,
    });
  });

  test('reports a detached HEAD as a changed branch fact', async () => {
    const repoDir = roots(await mkdtemp(join(tmpdir(), 'archon-aq-git-detached-')));
    await execFileAsync('git', ['init', '-b', 'main', repoDir]);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test User']);
    await writeFile(join(repoDir, 'README.md'), 'hello\n');
    await execFileAsync('git', ['-C', repoDir, 'add', 'README.md']);
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    await execFileAsync('git', ['-C', repoDir, 'checkout', '--detach', 'HEAD']);

    const store = makeFakeStore({
      getWorkflowRun: async () =>
        ({
          id: 'run-1',
          codebase_id: null,
          working_path: repoDir,
          metadata: {},
        }) as unknown as WorkflowRun,
      getItemAsk: async id => makeStoredAsk(id, { git_branch: 'main' }),
    });

    const facts = await createCurrentFactsReader(store, { env: {} })(makeAskItem());
    expect(facts).toEqual({ git_branch: null });
  });
});
