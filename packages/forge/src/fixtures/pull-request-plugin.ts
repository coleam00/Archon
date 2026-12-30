/**
 * A forge at `forge.test` whose pull requests stand as the JSON map in the file `--state` names
 * says: number to `open`, `closed`, `merged`, or `down` for a forge that refuses the read. The
 * file is read on each call, so a test moves a pull request by writing it, and each `pr.view` adds
 * a line to `<state>.reads`.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import type { ForgeRequest } from '../operations';

const args = process.argv.slice(2);
const file = args[args.indexOf('--state') + 1] ?? '';
const plugin = { name: 'pulls', version: '1.0.0' };
const answer = (value: unknown): void => void process.stdout.write(JSON.stringify(value));

if (args.includes('metadata')) {
  answer({
    protocol: 1,
    ...plugin,
    forge: 'pulls',
    hosts: ['forge.test'],
    capabilities: ['resolve', 'resolve:subject', 'pr.view'],
  });
} else {
  const request = (await Bun.stdin.json()) as ForgeRequest;
  const { operationId } = request;
  const succeed = (op: string, value: unknown): void =>
    answer({ operationId, ok: true, result: { op, value } });
  if (request.op === 'resolve') {
    const [, path, kind, number] =
      /^https:\/\/forge\.test\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)$/.exec(request.remote ?? '') ??
      [];
    const subject = { kind: kind === 'pull' ? 'pr' : 'issue', number: Number(number) };
    succeed(
      'resolve',
      path === undefined
        ? { kind: 'none', forge: 'none' }
        : { kind: 'resolved', forge: 'pulls', repo: { host: 'forge.test', path }, plugin, subject }
    );
  } else if (request.op === 'pr.view' && request.selector.kind === 'number') {
    const { repo, number } = request.selector.ref;
    appendFileSync(`${file}.reads`, `${String(number)}\n`);
    const states = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
    const state = states[String(number)] ?? 'open';
    const at = '2026-01-01T00:00:00Z';
    if (state === 'down') {
      process.exitCode = 1;
      answer({
        operationId,
        ok: false,
        error: { kind: 'authorization', message: 'login refused' },
      });
    } else
      succeed('pr.view', {
        pr: {
          repo,
          number,
          schemaVersion: 1,
          url: `https://${repo.host}/${repo.path}/pull/${String(number)}`,
          head: 'topic',
          base: 'main',
          is_draft: false,
          state,
          head_repo: repo,
          head_revision: 'a'.repeat(40),
          base_revision: 'b'.repeat(40),
          maintainer_can_modify: false,
        },
        title: 'A change',
        body: '',
        author: null,
        timestamps: {
          created_at: at,
          updated_at: at,
          merged_at: state === 'merged' ? at : null,
          closed_at: state === 'open' ? null : at,
        },
        merge_commit: state === 'merged' ? 'c'.repeat(40) : null,
      });
  }
}
