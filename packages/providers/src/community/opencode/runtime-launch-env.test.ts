// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { installArchonCliShim } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { acquireEmbeddedRuntime } from './runtime';

// The real SDK launches a stand-in `opencode` that records the PATH it started with and
// announces a server, so this proves what the SDK's own spawn hands the server.
describe.skipIf(process.platform === 'win32')('the embedded OpenCode server launch', () => {
  const track = trackTempRoots();
  const command = ['/opt/archon/bin/archon'];
  let saved: { path: string | undefined; cli: string | undefined; out: string | undefined };
  let root: string;

  beforeEach(async () => {
    saved = {
      path: process.env.PATH,
      cli: process.env.ARCHON_CLI_COMMAND,
      out: process.env.FAKE_OPENCODE_OUT,
    };
    root = track(await mkdtemp(join(tmpdir(), 'opencode-launch-')));
    await writeFile(
      join(root, 'opencode'),
      [
        '#!/bin/sh',
        'for arg; do case "$arg" in --port=*) port="${arg#--port=}";; esac; done',
        'printf %s "$PATH" > "$FAKE_OPENCODE_OUT"',
        'echo "opencode server listening on http://127.0.0.1:$port"',
        'exec sleep 30',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    process.env.PATH = root + delimiter + (saved.path ?? '');
    process.env.FAKE_OPENCODE_OUT = join(root, 'path.txt');
    process.env.ARCHON_CLI_COMMAND = JSON.stringify(command);
  });

  afterEach(() => {
    for (const [key, value] of [
      ['PATH', saved.path],
      ['ARCHON_CLI_COMMAND', saved.cli],
      ['FAKE_OPENCODE_OUT', saved.out],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("starts the server with the engine's archon shim first on PATH, leaving the engine's PATH as it was", async () => {
    const enginePath = process.env.PATH;
    const runtime = await acquireEmbeddedRuntime();
    try {
      expect(await readFile(join(root, 'path.txt'), 'utf8')).toBe(
        installArchonCliShim(command, undefined) + delimiter + enginePath
      );
      expect(process.env.PATH).toBe(enginePath);
    } finally {
      // Stops the stand-in the SDK spawned. Not releaseEmbeddedRuntime: it also kills
      // whatever holds the announced port, which the stand-in never bound.
      runtime.server.close();
    }
  });
});
