import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const trackTempRoot = trackTempRoots();

// The pipe is the subject. A large pull request's `pr.files` response is megabytes;
// written with `console.log`, the host received a cut-off document and reported an
// invalid response. The host reads the plugin through `node:child_process`, as here.
test('a multi-megabyte response reaches the host whole', async () => {
  const plugin = join(import.meta.dir, 'plugin.ts');
  const script = [
    `import { respond } from ${JSON.stringify(plugin)};`,
    'void process.stdout.isTTY;',
    "await respond({ payload: 'x'.repeat(3_000_000) });",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', script], { cwd: import.meta.dir });
  const chunks: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  expect(code).toBe(0);
  const out = Buffer.concat(chunks).toString('utf8');
  expect((JSON.parse(out) as { payload: string }).payload).toHaveLength(3_000_000);
});

// Observe reaches GitHub only through this process, so the directory the host names in the
// environment has to reach the cache for any read to be free.
test('a second process revalidates the answer the first one kept in the host’s directory', async () => {
  const cacheDir = trackTempRoot(await mkdtemp(join(tmpdir(), 'archon-github-plugin-')));
  const conditions: (string | null)[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const condition = request.headers.get('if-none-match');
      conditions.push(condition);
      return condition === '"1"'
        ? new Response(null, { status: 304 })
        : Response.json([], { headers: { etag: '"1"' } });
    },
  });
  try {
    const host = `127.0.0.1:${String(server.port)}`;
    const request = JSON.stringify({
      operationId: 'opened',
      op: 'workitem.opened',
      repo: { host, path: 'o/r' },
      since: '2026-11-23T10:00:00Z',
    });
    for (let run = 0; run < 2; run++) {
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-env-file',
          join(import.meta.dir, 'plugin.ts'),
          'op',
          'workitem.opened',
        ],
        {
          stdin: new Blob([request]),
          stdout: 'pipe',
          env: {
            GITHUB_URL: `http://${host}`,
            ARCHON_FORGE_TOKEN: 'token',
            ARCHON_FORGE_CACHE_DIR: cacheDir,
          },
        }
      );
      expect(await new Response(child.stdout).json()).toMatchObject({
        ok: true,
        result: { value: { items: [] } },
      });
      expect(await child.exited).toBe(0);
    }
    expect(conditions).toEqual([null, '"1"']);
  } finally {
    await server.stop(true);
  }
});

test('the plugin executable bundles nothing of core but the GitHub client', async () => {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, 'plugin.ts')],
    target: 'bun',
    metafile: true,
  });
  const modules = Object.keys(build.metafile?.inputs ?? {}).map(path => path.replaceAll('\\', '/'));
  expect(modules.filter(path => path.includes('packages/core/') || path.startsWith('../core/')))
    // Relative to where the test runs, so only the end of the path is fixed.
    .toEqual([expect.stringMatching(/core\/src\/github-auth\/github-client\.ts$/)]);
});
