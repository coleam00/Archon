/**
 * A forge plugin whose first `pr.merge` is refused as rate-limited, with the limit ending two
 * seconds later, and whose next one merges. The file named by its first argument records the
 * refusal's `retryAt`; `<that file>.merged` records when the merge that followed arrived.
 */
import { existsSync, writeFileSync } from 'node:fs';

const plugin = { name: 'rate-limited-merge', version: '1.0.0' };
if (process.argv.includes('metadata')) {
  process.stdout.write(
    JSON.stringify({
      protocol: 1,
      ...plugin,
      forge: 'test',
      hosts: ['forge.example'],
      capabilities: ['resolve', 'resolve:subject', 'pr.view', 'pr.merge'],
      mutationConditions: { 'pr.merge': ['head'] },
      token_env: [],
    })
  );
  process.exit(0);
}

const refusedFile = process.argv[2];
const input = (await Bun.stdin.json()) as {
  operationId: string;
  op: string;
  ref?: { number: number };
  selector?: { ref: { number: number } };
  method?: 'merge' | 'squash';
  conditions?: { head: string };
};
const repo = { host: 'forge.example', path: 'o/r' };
const number = input.ref?.number ?? input.selector?.ref.number ?? 7;
const ref = { repo, number };
const at = '2026-12-08T12:00:00Z';
const pr = {
  schemaVersion: 1,
  repo,
  number,
  url: `https://forge.example/o/r/pull/${String(number)}`,
  head: `feat/${String(number)}`,
  base: 'main',
  is_draft: false,
  state: 'merged',
  head_repo: repo,
  head_revision: 'b'.repeat(40),
  base_revision: 'c'.repeat(40),
  maintainer_can_modify: null,
};
const answer = (value: unknown): void => {
  process.stdout.write(
    JSON.stringify({ operationId: input.operationId, ok: true, result: { op: input.op, value } })
  );
};

if (input.op === 'resolve')
  answer({ kind: 'resolved', forge: 'test', repo, plugin, subject: { kind: 'pr', number } });
else if (input.op === 'pr.view')
  answer({
    pr,
    title: 'Ship it',
    body: '',
    timestamps: { created_at: at, merged_at: at, closed_at: at },
    merge_commit: 'a'.repeat(40),
  });
else if (input.op === 'pr.merge' && refusedFile !== undefined && !existsSync(refusedFile)) {
  const retryAt = new Date(Date.now() + 2_000).toISOString();
  writeFileSync(refusedFile, retryAt);
  process.stdout.write(
    JSON.stringify({
      operationId: input.operationId,
      ok: false,
      error: {
        kind: 'rate_limited',
        message: 'API rate limit exceeded',
        status: 403,
        retryAt,
      },
      mutation: {
        op: 'pr.merge',
        target: ref,
        outcome: 'refused',
        merge: { method: input.method, conditions: input.conditions },
      },
    })
  );
  // A plugin's failure answer exits non-zero.
  process.exitCode = 1;
} else {
  if (input.op === 'pr.merge' && refusedFile !== undefined)
    writeFileSync(`${refusedFile}.merged`, new Date().toISOString());
  answer({
    target: ref,
    outcome: 'applied',
    changed: true,
    pr,
    method: input.method,
    conditions: input.conditions,
    enforcedConditions: ['head'],
    landed: { commit: 'a'.repeat(40), tree: 'd'.repeat(40), parents: ['c'.repeat(40)] },
    merged_at: at,
  });
}
