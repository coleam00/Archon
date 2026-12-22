// @archon-test-isolated
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

const tempRoots = trackTempRoots();
const cliPath = join(import.meta.dir, 'cli.ts');
const telemetryPath = join(import.meta.dir, '../../paths/src/telemetry.ts');
const transportPath = join(import.meta.dir, '../../paths/src/telemetry-transport.ts');
// The CLI's own 75 ms exit flush drops the batch on purpose when ingestion is
// slow, so a loaded host would see nothing. The CLI children here assert
// delivery, not that deadline: their flush waits for the host's answer, and
// this budget only bounds a broken host. The deadline itself is bounded by
// 'exit flush returns at the 75 ms deadline ...' in packages/paths/src/telemetry.test.ts.
const FLUSH_BUDGET_MS = 10_000;

function childEnv(host: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ARCHON_HOME: tempRoots(mkdtempSync(join(tmpdir(), 'archon-telemetry-exit-'))),
    ARCHON_TELEMETRY_DISABLED: '',
    DO_NOT_TRACK: '',
    CI: '',
    POSTHOG_API_KEY: 'phc_local_test',
    POSTHOG_HOST: host,
    LOG_LEVEL: 'error',
  };
}
async function runChild(
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, ...args], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20000,
  });
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  } finally {
    if (child.exitCode === null) child.kill();
  }
}

describe('telemetry exit transport', () => {
  it('counts help, version, and usage errors once on a responsive host, and honors opt-out', async () => {
    const events: { event: string; properties: Record<string, unknown> }[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(request) {
        const bytes = new Uint8Array(await request.arrayBuffer());
        const text = new TextDecoder().decode(
          request.headers.get('content-encoding') === 'gzip' ? Bun.gunzipSync(bytes) : bytes
        );
        const payload = JSON.parse(text) as { batch: typeof events };
        events.push(...payload.batch);
        return Response.json({ status: 'ok' });
      },
    });
    const preload = join(
      tempRoots(mkdtempSync(join(tmpdir(), 'archon-telemetry-preload-'))),
      'preload.ts'
    );
    writeFileSync(
      preload,
      `import { mock } from 'bun:test';
const path = ${JSON.stringify(transportPath)};
const transport = await import(path);
// Capture before mocking: Bun patches the live namespace, so the export would become the mock.
const real = transport.shutdownTelemetry;
mock.module(path, () => ({ ...transport, shutdownTelemetry: () => real(${FLUSH_BUDGET_MS}) }));
`
    );
    const cli = (...args: string[]): string[] => ['--preload', preload, cliPath, ...args];
    try {
      for (const [args, code] of [
        [['--help'], 0],
        [['--version'], 0],
        [['--not-a-valid-flag'], 1],
        // Help never boots the server, so the CLI counts it.
        [['serve', '--help'], 0],
      ] as const) {
        const before = events.length;
        const result = await runChild(cli(...args), childEnv(server.url.href));
        expect(result.code).toBe(code);
        expect(events.slice(before)).toMatchObject([
          {
            event: 'archon_started',
            properties: { surface: 'cli', $ip: '', $process_person_profile: false },
          },
        ]);
      }
      const result = await runChild(cli('--help'), {
        ...childEnv(server.url.href),
        ARCHON_TELEMETRY_DISABLED: '1',
      });
      expect(result.code).toBe(0);
      expect(events).toHaveLength(4);

      // The parent CLI already reported a detached run owner's invocation.
      const owner = await runChild(cli('--help'), {
        ...childEnv(server.url.href),
        ARCHON_DETACHED_RUN_OWNER: '1',
      });
      expect(owner.code).toBe(0);
      expect(events).toHaveLength(4);
    } finally {
      await server.stop(true);
    }
  });

  it('cancels stalled ingestion so a child using shutdown can exit naturally', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return Promise.withResolvers<Response>().promise;
      },
    });
    try {
      // The transport reads the global fetch at call time, so wrap it before the
      // imports to see the signal on the batch request.
      const source = `const called = Promise.withResolvers();
        const real = globalThis.fetch;
        globalThis.fetch = Object.assign((url, options) => {
          called.resolve(options?.signal);
          return real(url, options);
        }, { preconnect: real.preconnect });
        const { captureArchonStarted } = await import(${JSON.stringify(telemetryPath)});
        const { shutdownTelemetry } = await import(${JSON.stringify(transportPath)});
        captureArchonStarted({ surface: 'cli' });
        await shutdownTelemetry();
        const signal = await called.promise;
        console.log(JSON.stringify({ aborted: signal?.aborted ?? null }));`;
      const result = await runChild(['-e', source], childEnv(server.url.href));
      // The SDK's deadline only races its flush and leaves the fetch, its 10 s
      // timer and its socket alive. The transport must abort that fetch by the
      // time shutdownTelemetry returns, so the child, which never calls
      // process.exit, ends on its own.
      expect(JSON.parse(result.stdout)).toEqual({ aborted: true });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
    } finally {
      await server.stop(true);
    }
  });
});
