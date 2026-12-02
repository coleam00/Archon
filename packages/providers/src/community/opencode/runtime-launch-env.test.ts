// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { installArchonCliShim } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { acquireEmbeddedRuntime, resetEmbeddedRuntime } from './runtime';

// The real SDK launches a stand-in `opencode` that records the PATH it started with, then
// waits for the test's go-ahead before announcing a server. That proves what the SDK's own
// spawn hands the server, and lets the test read the engine's PATH while startup is pending.
describe.skipIf(process.platform === 'win32')('the embedded OpenCode server launch', () => {
  const track = trackTempRoots();
  const command = ['/opt/archon/bin/archon'];
  const keys = ['PATH', 'ARCHON_CLI_COMMAND', 'ARCHON_HOME', 'FAKE_OPENCODE_DIR'] as const;
  let saved: Record<(typeof keys)[number], string | undefined>;
  let root: string;

  beforeEach(async () => {
    saved = Object.fromEntries(keys.map(key => [key, process.env[key]])) as typeof saved;
    root = track(await mkdtemp(join(tmpdir(), 'opencode-launch-')));
    process.env.ARCHON_HOME = join(root, 'home');
    process.env.FAKE_OPENCODE_DIR = root;
    process.env.ARCHON_CLI_COMMAND = JSON.stringify(command);
  });

  afterEach(() => {
    resetEmbeddedRuntime();
    for (const key of keys) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** Write the stand-in `opencode` into `dir`. It names its tools absolutely: PATH may be the shim alone. */
  async function writeStandIn(dir: string): Promise<void> {
    await writeFile(
      join(dir, 'opencode'),
      [
        '#!/bin/sh',
        'for arg; do case "$arg" in --port=*) port="${arg#--port=}";; esac; done',
        'printf %s "$PATH" > "$FAKE_OPENCODE_DIR/path.txt"',
        'while [ ! -e "$FAKE_OPENCODE_DIR/go" ]; do /bin/sleep 0.02; done',
        'echo "opencode server listening on http://127.0.0.1:$port"',
        'exec /bin/sleep 30',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
  }

  /**
   * Start the runtime and, once the stand-in has started and before it announces, return the
   * PATH it started with and whether the engine's own env then holds a PATH key and its value.
   */
  async function launch(): Promise<{ spawned: string; engine: [boolean, string | undefined] }> {
    const acquired = acquireEmbeddedRuntime();
    const pathFile = join(root, 'path.txt');
    while (!existsSync(pathFile)) await Bun.sleep(10);
    const engine: [boolean, string | undefined] = ['PATH' in process.env, process.env.PATH];
    await writeFile(join(root, 'go'), '');
    // Stops the stand-in the SDK spawned. Not releaseEmbeddedRuntime: it also kills
    // whatever holds the announced port, which the stand-in never bound.
    (await acquired).server.close();
    return { spawned: await readFile(pathFile, 'utf8'), engine };
  }

  it("starts the server with the engine's archon shim first on PATH, restored before startup settles", async () => {
    await writeStandIn(root);
    process.env.PATH = root + delimiter + (saved.PATH ?? '');
    const enginePath = process.env.PATH;
    const { spawned, engine } = await launch();
    expect(spawned).toBe(installArchonCliShim(command) + delimiter + enginePath);
    expect(engine).toEqual([true, enginePath]);
  });

  it('starts the server with the shim alone when the engine has no PATH, and leaves it absent', async () => {
    const shimDir = installArchonCliShim(command);
    await writeStandIn(shimDir);
    delete process.env.PATH;
    const { spawned, engine } = await launch();
    expect(spawned).toBe(shimDir);
    expect(engine).toEqual([false, undefined]);
  });
});
