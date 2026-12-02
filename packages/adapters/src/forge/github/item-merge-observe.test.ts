/**
 * A run's end reads an item's merge through the GitHub plugin's own reads, over a fake
 * GitHub: `pr.view` reports the merge commit and time from the pull request's REST record,
 * with no comparison against its base branch, so a merge into a branch deleted since is
 * still recorded.
 */
import { expect, test } from 'bun:test';
import type { ForgeRequest } from '@archon/forge/operations';
import { observeItemMerge, type ItemMergeStore } from '@archon/workflows/item-merge-observe';
import type { ItemMerge } from '@archon/workflows/schemas/item-merge';
import { handleGithubOperation } from './operations';

const url = 'https://github.com/archon/test/pull/7';
const mergedAt = '2026-11-30T12:00:00Z';
const item = { id: 'item-1', projectKey: 'p', key: 'order' };
const ref = { repo: { host: 'github.com', path: 'archon/test' }, number: 7 };

/**
 * GitHub's REST record of pull request 7; any other request, GraphQL included, is refused.
 * Every URL asked for is kept in `requested`.
 */
function github(pull: { merged: boolean }, requested: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    requested.push(String(input));
    if (!String(input).endsWith('/repos/archon/test/pulls/7'))
      return Response.json({ message: 'Not Found' }, { status: 404 });
    return Response.json({
      number: 7,
      node_id: 'PR_7',
      html_url: url,
      title: 'Ship it',
      body: null,
      state: pull.merged ? 'closed' : 'open',
      draft: false,
      merged: pull.merged,
      // GitHub also sets it on an open pull request, where it names a test merge.
      merge_commit_sha: 'a'.repeat(40),
      created_at: '2026-11-29T12:00:00Z',
      merged_at: pull.merged ? mergedAt : null,
      closed_at: pull.merged ? '2026-11-30T12:00:05Z' : null,
      head: { ref: 'feat/x', sha: 'b'.repeat(40), repo: null },
      // The base branch was deleted after the merge; the record still names it.
      base: { ref: 'release/1', sha: 'c'.repeat(40) },
    });
  }) as typeof fetch;
}

test('a pull request merged into a base branch deleted since is recorded with its merge', async () => {
  const merges: ItemMerge[] = [];
  const landings: string[] = [];
  const store: ItemMergeStore = {
    getItem: async () => item,
    getItemChange: async () => ({ change: url, recordedAt: mergedAt, fromRun: null }),
    getItemMerge: async () => merges[0] ?? null,
    recordItemMerge: async ({ change, commit, at, via, fromRun }) => {
      merges.push({ change, commit, at, recordedAt: at, via, fromRun });
      return { merge: merges[0] as ItemMerge, recorded: true };
    },
    getItemLanding: async () => null,
    recordItemLanding: async ({ branch }) => {
      landings.push(branch);
      return { branch, recordedAt: mergedAt, fromRun: null };
    },
    createWorkflowEvent: async () => undefined,
  };
  const requested: string[] = [];
  const fetchImpl = github({ merged: true }, requested);
  await observeItemMerge(
    store,
    { id: 'run-1', item_id: item.id },
    async () => ({ cliCommand: ['archon'], env: {}, cwd: '/w' }),
    async (op, request) => ({
      response: await handleGithubOperation({ ...request, op, operationId: 'o' } as ForgeRequest, {
        token: 'token',
        fetch: fetchImpl,
      }),
    })
  );
  expect(merges).toEqual([
    expect.objectContaining({ change: url, commit: 'a'.repeat(40), at: mergedAt, via: 'engine' }),
  ]);
  expect(landings).toEqual(['release/1']);
  // The merge is read from the pull request's own record alone: no comparison with its base.
  expect(requested).toEqual(['https://api.github.com/repos/archon/test/pulls/7']);
});

test("an open pull request's test merge is not reported as its merge commit", async () => {
  const response = await handleGithubOperation(
    { operationId: 'o', op: 'pr.view', selector: { kind: 'number', ref } },
    { token: 'token', fetch: github({ merged: false }) }
  );
  expect(response).toMatchObject({ ok: true, result: { value: { merge_commit: null } } });
});
