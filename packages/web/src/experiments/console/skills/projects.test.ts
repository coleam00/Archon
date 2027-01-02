import { afterEach, expect, test } from 'bun:test';
import {
  type AddedProject,
  addProjectByPath,
  addProjectByUrl,
  inspectProjectBaseBranch,
  removeProject,
  renameProject,
} from './projects';
import { toProject } from '../primitives/project';
import type { components } from '../../../lib/api.generated';

const raw: components['schemas']['Codebase'] = {
  id: 'project',
  name: 'owner/repo',
  default_cwd: '/repo',
  repository_url: null,
  default_branch: null,
  kind: 'repo',
  ai_assistant_type: 'claude',
  created_at: '2026-10-04T00:00:00Z',
  updated_at: '2026-10-04T00:00:00Z',
};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('normalization preserves unset and explicit branch choices without inventing main', () => {
  expect(toProject(raw).defaultBranch).toBeNull();
  expect(toProject({ ...raw, default_branch: 'release' }).defaultBranch).toBe('release');
});

test('a listed project carries the project that stands for its remote and what is wrong with its checkout', () => {
  const duplicate_of = { id: 'first', name: 'owner/first' };
  const problem = { kind: 'missing_checkout' as const, message: 'Move the project.' };
  expect(toProject({ ...raw, item_packs: [], duplicate_of, problem })).toMatchObject({
    duplicateOf: duplicate_of,
    problem,
  });
  expect(toProject({ ...raw, item_packs: [] })).toMatchObject({ duplicateOf: null, problem: null });
});

test('registration posts to the add operation, omitting a default branch, and returns its project', async () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = [];
  const project: AddedProject = {
    id: 'project',
    name: 'owner/repo',
    kind: 'repo',
    key: 'owner/repo',
    path: '/repo',
    baseBranch: null,
  };
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as unknown,
    });
    return Promise.resolve(
      new Response(JSON.stringify({ project, registered: true }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;
  expect(await addProjectByUrl('https://example.com/repo')).toEqual({
    project,
    registered: true,
  });
  await addProjectByPath('/repo', 'release');
  await addProjectByPath('/git-root', null, true);
  expect(requests).toEqual(
    [
      { url: 'https://example.com/repo' },
      { path: '/repo', baseBranch: 'release' },
      { path: '/git-root', folder: true },
    ].map(body => ({ url: '/api/project/add', method: 'POST', body }))
  );
});

test('inspection uses the typed read-only API and preserves unknown defaults and folders', async () => {
  for (const result of [
    { kind: 'repo', defaultBranch: 'dev', reason: null },
    { kind: 'repo', defaultBranch: null, reason: 'unknown_head' },
    { kind: 'folder' },
  ] satisfies components['schemas']['InspectBaseBranchResponse'][]) {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain('/api/codebases/base-branch');
      expect(JSON.parse(String(init?.body))).toEqual({ path: '/repo' });
      return Promise.resolve(
        new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } })
      );
    }) as typeof fetch;
    expect(await inspectProjectBaseBranch({ path: '/repo' })).toEqual(result);
  }
});

test('rename sends the project and its new name to the rename operation', async () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as unknown,
    });
    return Promise.resolve(
      new Response(JSON.stringify({ project: { id: 'project', name: 'qes' } }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  await renameProject('project', 'qes');

  expect(requests).toEqual([
    { url: '/api/project/rename', method: 'POST', body: { project: 'project', name: 'qes' } },
  ]);
});

test('remove sends the project to the remove operation', async () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method,
      body: JSON.parse(String(init?.body)) as unknown,
    });
    return Promise.resolve(
      new Response(JSON.stringify({ removed: { id: 'project', name: 'owner/repo' } }), {
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }) as typeof fetch;

  await removeProject('project');

  expect(requests).toEqual([
    { url: '/api/project/remove', method: 'POST', body: { project: 'project' } },
  ]);
});
