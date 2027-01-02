// @archon-test-windows
/** Many processes publishing one source at once, as starts released together do. */
import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_VERSION } from '@archon/paths/bundled-build';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WorkflowSourceConfig } from '../schemas/workflow-run';
import { loadWorkflowSource } from './load';
import { digestEntries, foldDigest, writeManifest } from './manifest';

const PROCESSES = 5;
const PUBLICATIONS = 10;
const FILES = 3;
const CONFIG: WorkflowSourceConfig = { load_default_workflows: true, load_default_commands: true };

const children: Bun.Subprocess<'ignore', 'pipe', 'pipe'>[] = [];
let root: string | undefined;
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
  if (root !== undefined) await removeTempTree(root);
  root = undefined;
});

/**
 * Publishes its staged captures at once, in a process that is busy with other work. With
 * `stall`, that work blocks once for longer than any start waits, as soon as it gets to run
 * while this process holds the store's lock.
 */
const PUBLISHER = `
  import { existsSync, readFileSync } from 'node:fs';
  import { join } from 'node:path';
  import { publishCapture } from ${JSON.stringify(join(import.meta.dir, 'store.ts'))};
  const [root, name, stall] = process.argv.slice(1);
  const lock = join(root, 'workflow-source', 'store', 'lock');
  const holdsLock = () => {
    try {
      return JSON.parse(readFileSync(lock, 'utf8')).pid === process.pid;
    } catch {
      return false;
    }
  };
  console.log('ready');
  while (!existsSync(join(root, 'go'))) await Bun.sleep(1);
  let busy = true;
  let stalled = false;
  const work = () => {
    if (!busy) return;
    if (stall === 'stall') {
      if (!stalled && holdsLock()) {
        stalled = true;
        Bun.sleepSync(11_000);
      }
    } else Bun.sleepSync(2);
    setImmediate(work);
  };
  setImmediate(work);
  const published = await Promise.allSettled(
    Array.from({ length: ${String(PUBLICATIONS)} }, (_, i) => {
      const run = name + '-' + i;
      return publishCapture({
        staging: join(root, 'staged-source', run),
        runRoot: join(root, 'workflow-source', 'runs', run),
      });
    })
  );
  busy = false;
  console.log(JSON.stringify(published.map(p => p.status === 'fulfilled' ? p.value : String(p.reason))));
`;

test('publications from several busy processes wait for each other, and none is refused', async () => {
  const at = await mkdtemp(join(tmpdir(), 'archon-source-publish-'));
  root = at;
  let digest = '';
  for (let p = 0; p < PROCESSES; p++) {
    for (let i = 0; i < PUBLICATIONS; i++) {
      const staging = join(at, 'staged-source', `p${String(p)}-${String(i)}`);
      await mkdir(join(staging, 'project'), { recursive: true });
      for (let file = 0; file < FILES; file++)
        await writeFile(join(staging, 'project', `${String(file)}.md`), `file ${String(file)}\n`);
      digest = foldDigest(await digestEntries(staging));
      await writeManifest(staging, {
        version: 1,
        engine_version: BUNDLED_VERSION,
        origin: '/authoring',
        captured_at: '2027-01-01T00:00:00.000Z',
        digest,
        file_count: FILES,
        byte_count: 0,
        scopes: ['project'],
        source_config: CONFIG,
      });
    }
  }

  const outputs = Array.from({ length: PROCESSES }, (_, p) => {
    const child = Bun.spawn(
      [process.execPath, '-e', PUBLISHER, at, `p${String(p)}`, p === 0 ? 'stall' : 'work'],
      {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, LOG_LEVEL: 'silent' },
      }
    );
    children.push(child);
    return { child, lines: child.stdout.pipeThrough(new TextDecoderStream()).getReader() };
  });
  for (const { lines } of outputs) expect((await lines.read()).value).toContain('ready');
  await writeFile(join(at, 'go'), '');

  const results = await Promise.all(
    outputs.map(async ({ child, lines }) => {
      let text = '';
      for (;;) {
        const part = await lines.read();
        if (part.done) break;
        text += part.value;
      }
      expect({ code: await child.exited, stderr: await new Response(child.stderr).text() }).toEqual(
        { code: 0, stderr: '' }
      );
      return JSON.parse(text) as string[];
    })
  );

  const entries = (await readdir(join(at, 'workflow-source', 'store'))).filter(
    name => !name.startsWith('.')
  );
  expect(entries).toHaveLength(1);
  const [key] = entries;
  expect(results.flat()).toEqual(Array<string>(PROCESSES * PUBLICATIONS).fill(key ?? ''));
  const runsDir = join(at, 'workflow-source', 'runs');
  const runs = await readdir(runsDir);
  expect(runs).toHaveLength(PROCESSES * PUBLICATIONS);
  for (const run of runs) await loadWorkflowSource(join(runsDir, run), digest, CONFIG, key);
}, 60_000);
