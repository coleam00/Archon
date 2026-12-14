/**
 * A forge plugin whose pull requests are merged outside Archon, as `gh pr merge` would
 * leave them. `pr.create` opens pull request <n> for head `feat/<n>`; every later `pr.view`
 * reports it merged.
 */
export {};

const plugin = { name: 'merged-pr', version: '1.0.0' };
if (process.argv.includes('metadata')) {
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      ...plugin,
      forge: 'test',
      hosts: ['forge.example'],
      capabilities: ['resolve', 'resolve:subject', 'pr.create', 'pr.view'],
      // Supplied only by the project's config env in the spec.
      token_env: ['MERGED_PR_TOKEN'],
    })
  );
  process.exit(0);
}

const input = (await Bun.stdin.json()) as {
  operationId: string;
  op: string;
  remote?: string;
  head?: string;
  headRevision?: string;
  ref?: { number: number };
  selector?: { ref: { number: number } };
};
const repo = { host: 'forge.example', path: 'o/r' };
const number = Number(
  input.head?.split('/').pop() ??
    input.remote?.split('/').pop() ??
    input.ref?.number ??
    input.selector?.ref.number
);
const created = input.op === 'pr.create';
const at = '2026-11-30T12:00:00Z';
const pr = {
  schemaVersion: 1,
  repo,
  number,
  url: `https://forge.example/o/r/pull/${String(number)}`,
  head: input.head ?? `feat/${String(number)}`,
  base: 'release/1',
  is_draft: false,
  state: created ? 'open' : 'merged',
  head_repo: repo,
  head_revision: input.headRevision ?? 'b'.repeat(40),
  base_revision: 'c'.repeat(40),
  maintainer_can_modify: null,
};
const value =
  input.op === 'resolve'
    ? { kind: 'resolved', forge: 'test', repo, plugin, subject: { kind: 'pr', number } }
    : created
      ? { target: repo, outcome: 'applied', changed: true, pr }
      : {
          pr,
          title: 'Ship it',
          body: '',
          timestamps: { created_at: at, merged_at: at, closed_at: at },
          merge_commit: 'a'.repeat(40),
        };
process.stdout.write(
  JSON.stringify({ operationId: input.operationId, ok: true, result: { op: input.op, value } })
);
