import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFilesOperationEntries } from '@archon/core/operations/run-files-operations';
import type { WorkflowHost } from '@archon/core/workflows/host-store';
import { runFilesReader } from '@archon/core/workflows/run-files-read';
import { removeTempTree } from '@archon/paths/test-utils';
import { runOperationCommand } from './operator-operations';
import { runArtifactsHost, runLogHost } from './run-files-text';

const RUN_ID = '11111111-2222-3333-4444-555555555555';
const originalHome = process.env.ARCHON_HOME;
let home = '';
let stdout: Uint8Array[] = [];
let stdoutSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'archon-run-files-'));
  process.env.ARCHON_HOME = home;
  stdout = [];
  stdoutSpy = spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
    done?: (error?: Error | null) => void
  ) => {
    stdout.push(Buffer.from(chunk as string));
    done?.();
    return true;
  }) as typeof process.stdout.write);
});

afterEach(async () => {
  stdoutSpy.mockRestore();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  await removeTempTree(home);
});

test('a file and the log are printed as the exact bytes they hold', async () => {
  const artifacts = join(home, 'artifacts', 'runs', RUN_ID);
  mkdirSync(artifacts, { recursive: true });
  mkdirSync(join(home, 'logs'));
  // A byte order mark and no last newline; then bytes that are no text.
  const report = Buffer.from('\ufeff# Report \u2713');
  const clip = Buffer.from('89504e4700fffe0a', 'hex');
  const log = Buffer.from('{"type":"assistant"}\n');
  writeFileSync(join(artifacts, 'report.md'), report);
  writeFileSync(join(artifacts, 'clip.png'), clip);
  writeFileSync(join(home, 'logs', `${RUN_ID}.jsonl`), log);

  const host = {
    deps: {
      store: { getWorkflowRun: async () => ({ id: RUN_ID, output_root: home, codebase_id: null }) },
    },
    records: { codebases: { getCodebase: async () => null } },
  } as unknown as WorkflowHost;
  const { store } = host.deps;
  for (const [name, input, bytes] of [
    ['runArtifacts', { run: RUN_ID, path: 'report.md' }, report],
    ['runArtifacts', { run: RUN_ID, path: 'clip.png' }, clip],
    ['runLog', { run: RUN_ID }, log],
  ] as const) {
    stdout = [];
    const exit = await runOperationCommand(
      runFilesOperationEntries,
      { runFiles: runFilesReader({ store, codebases: host.records.codebases }), store },
      name,
      input,
      false,
      process.env,
      {},
      { runArtifacts: runArtifactsHost(host, home), runLog: runLogHost(host, home) },
      home
    );
    expect(Number(exit)).toBe(0);
    expect(Buffer.concat(stdout)).toEqual(bytes);
  }
});
