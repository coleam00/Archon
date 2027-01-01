import {
  mockGetWorkflowRun,
  mockArchonHome,
  setMockArchonHome,
  wsRoot,
  mockGetCodebase,
  MOCK_RUNNING_RUN,
  makeApp,
} from '../test/api-workflow-runs-harness';
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { mkdir, mkdtemp, symlink, writeFile, realpath } from 'fs/promises';
import * as fsPromises from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

describe('GET /api/artifacts/:runId/* over one run', () => {
  const runId = 'run-shared';
  const originalMockHome = mockArchonHome;
  let dir: string;
  beforeEach(async () => {
    setMockArchonHome(await mkdtemp(join(tmpdir(), 'archon-artifacts-home-')));
    const root = join(wsRoot(), '_local', 'workspace');
    dir = join(root, 'artifacts', 'runs', runId);
    await mkdir(dir, { recursive: true });
    mockGetCodebase.mockReset();
    mockGetWorkflowRun.mockReset();
    mockGetWorkflowRun.mockImplementation(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: null,
      output_root: root,
    }));
  });

  afterEach(async () => {
    mockGetWorkflowRun.mockReset();
    const used = mockArchonHome;
    setMockArchonHome(originalMockHome);
    await removeTempTree(used);
  });

  const get = async (path: string): Promise<Response> => makeApp().app.request(path);

  test('serves a binary file byte for byte, as a download', async () => {
    const bytes = Buffer.from('89504e47fffe00', 'hex');
    await writeFile(join(dir, 'report.png'), bytes);
    const response = await get(`/api/artifacts/${runId}/report.png`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('serves a text file that ends in half a character as text, byte for byte', async () => {
    const bytes = Buffer.from('step 1 ok\ncaf\u00e9').subarray(0, -1);
    await writeFile(join(dir, 'build.log'), bytes);
    const response = await get(`/api/artifacts/${runId}/build.log`);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  });

  test.each(['page.html', 'image.svg'])('a browser is not told to run %s', async name => {
    await writeFile(join(dir, name), '<svg onload="alert(1)"/>');
    const response = await get(`/api/artifacts/${runId}/${name}`);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('a run that is not there is a 404, and a failed project lookup a 500', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => null);
    expect((await get('/api/artifacts/no-run/plan.md')).status).toBe(404);

    mockGetWorkflowRun.mockImplementation(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-broken',
    }));
    mockGetCodebase.mockRejectedValueOnce(new Error('DB connection lost'));
    expect((await get(`/api/artifacts/${runId}/plan.md`)).status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/artifacts/:runId/* — the artifact file-serving endpoint
// (owner/repo derivation only; content serving hits the real filesystem)
// ---------------------------------------------------------------------------

describe('GET /api/artifacts/:runId/* storage-key resolution', () => {
  // These cases write real files under the resolved artifact dir, so point the
  // fake ARCHON_HOME at an OS temp dir — a hard-coded '/tmp/...' is not an
  // absolute path on Windows. Torn down per case, so no cross-test leakage.
  const originalMockHome = mockArchonHome;
  beforeEach(async () => {
    setMockArchonHome(await mkdtemp(join(tmpdir(), 'archon-artifacts-home-')));
    mockGetWorkflowRun.mockReset();
    mockGetCodebase.mockReset();
  });

  afterEach(async () => {
    const used = mockArchonHome;
    setMockArchonHome(originalMockHome);
    await removeTempTree(used);
  });

  test.each([
    ['ENOENT', 404],
    ['EACCES', 500],
  ] as const)('maps a post-resolution read failure %s to %d', async (code, status) => {
    const runId = 'run-read-error';
    const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
    const target = join(dir, 'report.md');
    await mkdir(dir, { recursive: true });
    await writeFile(target, '# report');
    const resolvedTarget = await realpath(target);
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-local',
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'workspace',
      kind: 'repo',
      default_cwd: '/home/u/workspace',
      storage_key: null,
    }));
    const { app } = makeApp();
    const read = spyOn(fsPromises, 'open').mockRejectedValueOnce(
      Object.assign(new Error('artifact read failed'), { code })
    );
    try {
      const response = await app.request(`/api/artifacts/${runId}/report.md`);
      expect(read).toHaveBeenCalledWith(resolvedTarget, 'r');
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: code === 'ENOENT' ? 'Artifact file not found' : 'Failed to read artifact file',
      });
    } finally {
      read.mockRestore();
    }
  });

  test('publishes the encoded filename contract without replacing wildcard serving', async () => {
    const { app } = makeApp();
    const document = app.getOpenAPIDocument({
      openapi: '3.0.0',
      info: { title: 'Artifacts', version: '1' },
    });
    const operation = document.paths?.['/api/artifacts/{runId}/{filename}']?.get;
    expect(operation).toBeDefined();
    expect(operation?.parameters).toEqual([
      expect.objectContaining({ in: 'path', name: 'runId', required: true }),
      expect.objectContaining({ in: 'path', name: 'filename', required: true }),
    ]);
    expect(operation?.responses['200']).toEqual({
      description: 'Artifact file contents',
      content: {
        'text/plain': { schema: { type: 'string' } },
        'text/markdown': { schema: { type: 'string' } },
        'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
      },
    });
    for (const status of ['400', '404', '500']) {
      expect(operation?.responses[status]).toEqual(
        expect.objectContaining({
          content: expect.objectContaining({ 'application/json': expect.anything() }),
        })
      );
    }
  });

  test.each(['review/a report 100%.md', 'review/nested/result.txt'])(
    'serves a complete encoded relative filename: %s',
    async filename => {
      const runId = 'run-encoded-content';
      const root = join(wsRoot(), '_local', 'workspace');
      const dir = join(root, 'artifacts', 'runs', runId);
      const target = join(dir, filename);
      await mkdir(join(target, '..'), { recursive: true });
      await writeFile(target, 'encoded content café');
      mockGetWorkflowRun.mockResolvedValueOnce({
        ...MOCK_RUNNING_RUN,
        id: runId,
        codebase_id: null,
        output_root: root,
      });
      const { app } = makeApp();
      const response = await app.request(`/api/artifacts/${runId}/${encodeURIComponent(filename)}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('encoded content café');
    }
  );

  test('returns 404 when there is no codebase and no output_root to resolve from', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: 'run-serve-orphan',
      codebase_id: null,
    }));
    const { app } = makeApp();
    const response = await app.request('/api/artifacts/run-serve-orphan/plan.md');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('could not resolve');
  });

  test('serves a folder project’s artifact (404 before #2200)', async () => {
    const runId = 'run-serve-folder';
    const dir = join(wsRoot(), '_folder', 'my-ops-folder', 'artifacts', 'runs', runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'plan.md'), '# folder plan');
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-folder',
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'My Ops Folder',
      kind: 'folder',
      default_cwd: '/srv/ops',
      storage_key: null,
    }));
    const { app } = makeApp();
    const response = await app.request(`/api/artifacts/${runId}/plan.md`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await response.text()).toBe('# folder plan');
  });

  test('serves a no-remote local repo’s artifact (404 before #2200)', async () => {
    const runId = 'run-serve-local';
    const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'plan.txt'), 'local plan');
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-local',
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'workspace',
      kind: 'repo',
      default_cwd: '/home/u/workspace',
      storage_key: null,
    }));
    const { app } = makeApp();
    const response = await app.request(`/api/artifacts/${runId}/plan.txt`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await response.text()).toBe('local plan');
  });

  test('an out-of-tree output_root falls through to re-derivation and still serves', async () => {
    // Move ARCHON_HOME (a machine migration, a restored backup) and every stamped root is
    // out of tree. output_root is write-once, so refusing here would hide every older run's
    // files for good, though they lie under the new home.
    const runId = 'run-serve-stale-root';
    const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'plan.md'), '# still here');

    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-1',
      output_root: '/previous/archon/home/workspaces/_local/workspace',
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'workspace',
      kind: 'repo',
      default_cwd: '/home/u/workspace',
      storage_key: null,
    }));

    const { app } = makeApp();
    const response = await app.request(`/api/artifacts/${runId}/plan.md`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('# still here');
  });

  test('an untrusted output_root with nothing to re-derive from is unresolvable', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: 'run-serve-escape-root',
      codebase_id: null,
      output_root: '/etc',
      checkout_baseline: null,
      files_retired_at: null,
      item_id: null,
    }));
    const { app } = makeApp();
    const response = await app.request('/api/artifacts/run-serve-escape-root/passwd');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('could not resolve');
  });

  test('a valid owner/repo name resolves and proceeds to the file read', async () => {
    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: 'run-serve-ok',
      codebase_id: 'cb-ok',
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'acme/widgets',
      kind: 'repo',
      default_cwd: '/repos/widgets',
      storage_key: null,
    }));
    await mkdir(join(wsRoot(), 'acme', 'widgets', 'artifacts', 'runs', 'run-serve-ok'), {
      recursive: true,
    });
    const { app } = makeApp();
    const response = await app.request('/api/artifacts/run-serve-ok/plan.md');
    // No such file in the run's folder, distinct from the unresolvable-location rejection above.
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('Artifact file not found');
  });

  test('an artifact pointer from a run result addresses this route with no extra machinery', async () => {
    // #2453 — a workflow result may carry { type, run_id, path }, validated by the
    // producing node (packages/workflows/src/artifact-pointer.ts) against its own run's
    // artifacts root. Those two fields ARE this route's parameters: the pointer needs no
    // resolution surface of its own. The read side owns reachability and real-path checks
    // by design; this route checks lexical and real-path containment at read time
    // for stable artifact paths (#3160).
    const runId = 'run-serve-pointer';
    const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
    await mkdir(join(dir, 'review'), { recursive: true });
    await writeFile(join(dir, 'review', 'report.md'), '# the full report');

    const pointer = { type: 'archon_artifact', run_id: runId, path: 'review/report.md' };

    mockGetWorkflowRun.mockImplementationOnce(async () => ({
      ...MOCK_RUNNING_RUN,
      id: runId,
      codebase_id: 'cb-local',
    }));
    mockGetCodebase.mockImplementationOnce(async () => ({
      name: 'workspace',
      kind: 'repo',
      default_cwd: '/home/u/workspace',
      storage_key: null,
    }));
    const { app } = makeApp();
    const response = await app.request(`/api/artifacts/${pointer.run_id}/${pointer.path}`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('# the full report');
  });

  // Git-Bash cannot reliably create the symlinks these cases exercise.
  const isWin = process.platform === 'win32';

  test.skipIf(isWin)(
    'an escape symlink is refused with 404 and never leaks its target (#3160)',
    async () => {
      const runId = 'run-serve-symlink-escape';
      const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
      await mkdir(dir, { recursive: true });
      const sentinel = 'TOP_SECRET_SENTINEL_VALUE_DO_NOT_LEAK';
      await writeFile(join(mockArchonHome, 'secret.txt'), sentinel);
      await symlink(`../../../../../../secret.txt`, join(dir, 'escape.txt'));

      mockGetWorkflowRun.mockImplementationOnce(async () => ({
        ...MOCK_RUNNING_RUN,
        id: runId,
        codebase_id: 'cb-local',
      }));
      mockGetCodebase.mockImplementationOnce(async () => ({
        name: 'workspace',
        kind: 'repo',
        default_cwd: '/home/u/workspace',
        storage_key: null,
      }));

      const { app } = makeApp();
      const response = await app.request(`/api/artifacts/${runId}/escape.txt`);

      expect(response.status).toBe(404);
      const bodyText = await response.text();
      expect(bodyText).not.toContain(sentinel);
      const body = JSON.parse(bodyText) as { error: string };
      expect(body.error).toBe('Artifact file not found');
    }
  );

  test.skipIf(isWin)(
    'a sibling symlink inside the artifacts directory is still served (#3160)',
    async () => {
      const runId = 'run-serve-symlink-sibling';
      const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'target.md'), '# sibling target');
      await symlink('target.md', join(dir, 'link.md'));

      mockGetWorkflowRun.mockImplementationOnce(async () => ({
        ...MOCK_RUNNING_RUN,
        id: runId,
        codebase_id: 'cb-local',
      }));
      mockGetCodebase.mockImplementationOnce(async () => ({
        name: 'workspace',
        kind: 'repo',
        default_cwd: '/home/u/workspace',
        storage_key: null,
      }));

      const { app } = makeApp();
      const response = await app.request(`/api/artifacts/${runId}/link.md`);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('# sibling target');
    }
  );

  test.skipIf(isWin)(
    'still serves when the workspace itself is a symlinked ancestor (#3160)',
    async () => {
      const runId = 'run-serve-symlinked-workspace';
      const realWs = join(mockArchonHome, 'real-ws');
      await mkdir(realWs, { recursive: true });
      await symlink(realWs, wsRoot());
      const dir = join(wsRoot(), '_local', 'workspace', 'artifacts', 'runs', runId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'plan.md'), '# under a symlinked workspace');

      mockGetWorkflowRun.mockImplementationOnce(async () => ({
        ...MOCK_RUNNING_RUN,
        id: runId,
        codebase_id: 'cb-local',
      }));
      mockGetCodebase.mockImplementationOnce(async () => ({
        name: 'workspace',
        kind: 'repo',
        default_cwd: '/home/u/workspace',
        storage_key: null,
      }));

      const { app } = makeApp();
      const response = await app.request(`/api/artifacts/${runId}/plan.md`);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('# under a symlinked workspace');
    }
  );
});
