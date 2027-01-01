/**
 * The conformance fixtures of reading a run's artifacts and log: every surface runs them through
 * its own transport, from `runOperatorConformance`. Where a model reads the answer
 * (`transcribed`) a part is bounded and a binary file has no content; elsewhere both come whole.
 */
import { describe, expect, test } from 'bun:test';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ConformanceHost } from './operation.conformance';

interface Part {
  size: number;
  offset: number;
  next: number | null;
  encoding: string;
  content: string | null;
}

const isWin = process.platform === 'win32';
const MODEL_PART_BYTES = 32_768;

export function runFilesConformance(host: ConformanceHost): void {
  describe('run files operations', () => {
    const root = (): string => join(host.home, 'workspaces', 'files', 'project');

    /** A run whose artifacts folder is made, as its start makes it, and its `files` and log written. */
    async function runWith(
      files: Record<string, string | Uint8Array>,
      log?: string
    ): Promise<{ id: string; dir: string; logPath: string }> {
      const { id } = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: 'Write a report',
        codebase_id: host.codebaseId,
      });
      await host.store.updateWorkflowRun(id, { output_root: root() });
      const dir = join(root(), 'artifacts', 'runs', id);
      const logPath = join(root(), 'logs', `${id}.jsonl`);
      await mkdir(dir, { recursive: true });
      await mkdir(dirname(logPath), { recursive: true });
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(dir, path)), { recursive: true });
        await writeFile(join(dir, path), content);
      }
      if (log !== undefined) await writeFile(logPath, log);
      return { id, dir, logPath };
    }

    type Name = 'runArtifacts' | 'runLog';
    async function read(name: Name, input: Record<string, unknown>): Promise<Part> {
      const outcome = await host.call(name, input);
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as Part;
    }
    async function refusedCode(name: Name, input: Record<string, unknown>): Promise<string> {
      const outcome = await host.call(name, input);
      if (outcome.ok) throw new Error(`${name} answered ${JSON.stringify(outcome.result)}`);
      return outcome.refusal.code;
    }
    /** The bytes of every part `next` leads through, from the start. */
    async function joined(name: Name, input: Record<string, unknown>): Promise<Buffer> {
      const parts: Buffer[] = [];
      for (let offset: number | null = 0; offset !== null; ) {
        const part: Part = await read(name, { ...input, offset });
        parts.push(
          Buffer.from(part.content ?? '', part.encoding === 'base64' ? 'base64' : 'utf-8')
        );
        offset = part.next;
      }
      return Buffer.concat(parts);
    }

    test("lists a run's files without the engine's own, and reads one and the log", async () => {
      const log = '{"type":"workflow_start"}\n{"type":"assistant","content":"done"}\n';
      const { id, dir } = await runWith(
        {
          'review/report.md': '# Report \u2713\n',
          'plan.md': 'plan',
          '.archon/state.json': '{}',
          '.pr': '7',
        },
        log
      );
      const modifiedAt = expect.any(String);
      expect(await host.call('runArtifacts', { run: id })).toEqual({
        ok: true,
        result: {
          kind: 'listing',
          runId: id,
          artifactsDir: dir,
          files: [
            { path: '.pr', size: 1, modifiedAt },
            { path: 'plan.md', size: 4, modifiedAt },
            { path: 'review/report.md', size: 13, modifiedAt },
          ],
          omitted: 0,
          unreadable: [],
        },
      });
      const whole = { runId: id, modifiedAt, offset: 0, next: null, encoding: 'utf-8' };
      expect(await host.call('runArtifacts', { run: id, path: 'review/report.md' })).toEqual({
        ok: true,
        result: {
          kind: 'file',
          path: 'review/report.md',
          ...whole,
          size: 13,
          content: '# Report \u2713\n',
        },
      });
      expect(await host.call('runLog', { run: id })).toEqual({
        ok: true,
        result: { ...whole, size: log.length, content: log },
      });
    });

    test('a long text comes in parts that join to the file, cut between characters', async () => {
      // The three bytes of the sign cross the end of a model's first part.
      const text = `${'a'.repeat(MODEL_PART_BYTES - 1)}\u20ac${'b'.repeat(50)}`;
      const { id } = await runWith({ 'long.txt': text }, text);
      for (const [name, input] of [
        ['runArtifacts', { run: id, path: 'long.txt' }],
        ['runLog', { run: id }],
      ] as const) {
        const first = await read(name, input);
        expect(first).toMatchObject({
          size: MODEL_PART_BYTES + 52,
          encoding: 'utf-8',
          next: host.transcribed ? MODEL_PART_BYTES - 1 : null,
        });
        // A larger limit does not lift the bound.
        expect((await read(name, { ...input, limit: 1_000_000 })).next).toBe(first.next);
        expect((await joined(name, input)).toString()).toBe(text);
        expect((await joined(name, { ...input, limit: 16_384 })).toString()).toBe(text);
        // From inside the sign, as an offset taken from the size can be.
        expect(await read(name, { ...input, offset: MODEL_PART_BYTES })).toMatchObject({
          offset: MODEL_PART_BYTES + 2,
          content: 'b'.repeat(50),
          next: null,
        });
        expect(await read(name, { ...input, offset: 1_000_000 })).toMatchObject({
          content: '',
          next: null,
        });
      }
    });

    test('a binary file is answered by its size, with its bytes only where no model reads', async () => {
      const bytes = Buffer.from('89504e470d0a1a0a00e282ff80808041', 'hex');
      const { id } = await runWith({ 'clip.png': bytes });
      const input = { run: id, path: 'clip.png' };
      expect(await read('runArtifacts', input)).toMatchObject(
        host.transcribed
          ? { size: bytes.length, encoding: 'binary', content: null, next: null }
          : { size: bytes.length, encoding: 'base64', content: bytes.toString('base64') }
      );
      // Parts lose no byte, though one of them starts with a byte that only continues a character.
      if (!host.transcribed)
        for (const limit of [4, 5, 13])
          expect(await joined('runArtifacts', { ...input, limit })).toEqual(bytes);
    });

    test('a text with bytes that are not UTF-8 is read through to its end', async () => {
      // One bad byte in the first part, and a last character cut in half.
      const text = (bad: string, cut: string): string =>
        `step 1${bad} ok\n${'x'.repeat(MODEL_PART_BYTES)}\ncaf${cut}`;
      const bytes = Buffer.from(text('\xff', '\xc3'), 'latin1');
      const { id } = await runWith({ 'cut.log': bytes });
      const input = { run: id, path: 'cut.log' };
      expect((await read('runArtifacts', input)).encoding).toBe(
        host.transcribed ? 'utf-8' : 'base64'
      );
      expect(await joined('runArtifacts', input)).toEqual(
        host.transcribed ? Buffer.from(text('\ufffd', '\ufffd')) : bytes
      );
    });

    test('a list a model reads names 200 files and counts the rest', async () => {
      const names = Array.from({ length: 203 }, (_, n) => `${String(n).padStart(3, '0')}.md`);
      const { id } = await runWith(Object.fromEntries(names.map(name => [name, 'x'])));
      const { result } = (await host.call('runArtifacts', { run: id })) as {
        result: { files: unknown[]; omitted: number };
      };
      expect([result.files.length, result.omitted]).toEqual(host.transcribed ? [200, 3] : [203, 0]);
    });

    test('only files of the run are read', async () => {
      const { id, dir } = await runWith({ 'review/a.md': 'a' });
      const secret = join(host.home, 'secret.txt');
      await writeFile(secret, 'secret');
      const outside = ['../../../../../../secret.txt', secret, 'review', 'gone.md'];
      if (!isWin) {
        await symlink(secret, join(dir, 'link.txt'));
        outside.push('link.txt');
      }
      for (const path of outside)
        expect([path, await refusedCode('runArtifacts', { run: id, path })]).toEqual([
          path,
          'unknown_artifact',
        ]);
      // Nor is a log that leads to another file.
      if (!isWin) {
        const linked = await runWith({});
        await symlink(secret, linked.logPath);
        expect(await refusedCode('runLog', { run: linked.id })).toBe('files_absent');
      }
    });

    test('an empty list means that the run wrote nothing; anything else is refused', async () => {
      const empty = await runWith({});
      expect(await host.call('runArtifacts', { run: empty.id })).toMatchObject({
        ok: true,
        result: { files: [], omitted: 0, unreadable: [] },
      });
      expect(await refusedCode('runLog', { run: empty.id })).toBe('files_absent');

      const { id: unmade } = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: 'Not begun',
        codebase_id: host.codebaseId,
      });
      expect(await refusedCode('runArtifacts', { run: unmade })).toBe('files_absent');

      // Retention can leave some behind, which would read as all there was.
      const retired = await runWith({ 'left.md': 'left' }, '{}\n');
      await host.store.claimPendingWorkflowRun(retired.id);
      await host.store.completeWorkflowRun(retired.id, { duration_ms: 1 });
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        'UPDATE remote_agent_workflow_runs SET files_retired_at = $1 WHERE id = $2',
        [new Date().toISOString(), retired.id]
      );
      expect(await refusedCode('runArtifacts', { run: retired.id })).toBe('files_absent');
      expect(await refusedCode('runLog', { run: retired.id })).toBe('files_absent');

      const { id: nowhere } = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: 'In no project',
      });
      expect(await refusedCode('runArtifacts', { run: nowhere })).toBe('location_unknown');
      expect(await refusedCode('runLog', { run: nowhere })).toBe('location_unknown');
      expect(await refusedCode('runLog', { run: crypto.randomUUID() })).toBe('unknown_run');
    });

    test('a part is of one file', async () => {
      const { id } = await runWith({ 'plan.md': 'plan' });
      expect(await refusedCode('runArtifacts', { run: id, offset: 4 })).toBe('input_invalid');
    });
  });
}
