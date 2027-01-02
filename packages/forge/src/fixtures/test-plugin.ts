import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
export {};
const modeAt = args.indexOf('--mode');
const mode = modeAt >= 0 ? args[modeAt + 1] : 'ok';
const nameAt = args.indexOf('--name');
const name = nameAt >= 0 ? args[nameAt + 1] : 'test';
const command = args.find(value => value === 'metadata' || value === 'op');

if (command === 'metadata') {
  if (process.env.ARCHON_FORGE_TOKEN) throw new Error('metadata received credential');
  if (process.env.GITHUB_URL) throw new Error('metadata received GitHub origin');
  if (process.env.ARCHON_FORGE_CACHE_DIR) throw new Error('metadata received cache directory');
  if (mode === 'bad-metadata') process.stdout.write('{');
  else
    process.stdout.write(
      JSON.stringify({
        protocol: mode === 'bad-protocol' ? 2 : 1,
        name,
        version: '1.0.0',
        forge: mode === 'github-origin' ? 'github' : 'test',
        hosts: ['forge.example'],
        capabilities:
          mode === 'unsupported' || mode === 'remedies'
            ? []
            : [
                'resolve',
                'checks.state',
                ...(mode === 'normalized-resolve' ? ['repo.labels.list'] : []),
                ...(mode === 'access' || mode === 'no-login' ? ['pr.view'] : []),
                ...(mode === 'branch-heads' ? ['checks.commit'] : []),
              ],
        token_env: mode === 'token' || mode === 'access' ? ['TEST_FORGE_TOKEN'] : [],
        ...(mode === 'remedies'
          ? { remedies: { unsupported_op: 'Run the fixture upgrade.' } }
          : {}),
      })
    );
  process.exit(0);
}

if (mode === 'environment') {
  process.stdout.write(
    JSON.stringify({
      unrelated: process.env.UNRELATED_SECRET ?? null,
      token: process.env.ARCHON_FORGE_TOKEN ? 'present' : 'absent',
      original: process.env.TEST_FORGE_TOKEN ?? null,
    })
  );
} else if (mode === 'echo-head') {
  // A reply whose head holds the value of a secret-named env key and which echoes the forge token.
  process.stdout.write(
    JSON.stringify({ head: 'abc-feature', token: process.env.ARCHON_FORGE_TOKEN ?? null })
  );
} else if (mode === 'hang-child') {
  const pidFileAt = args.indexOf('--pid-file');
  const child = spawn(process.execPath, [join(import.meta.dir, 'heartbeat-process.ts')], {
    stdio: 'ignore',
    detached: process.platform === 'win32',
    windowsHide: true,
  });
  if (pidFileAt >= 0 && child.pid !== undefined)
    writeFileSync(args[pidFileAt + 1], String(child.pid));
  setInterval(Date.now, 1_000);
} else if (mode === 'leaves-child') {
  const child = spawn(process.execPath, [join(import.meta.dir, 'heartbeat-process.ts')], {
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  });
  process.stdout.write(String(child.pid), () => process.exit(3));
} else if (mode === 'hang') {
  setInterval(Date.now, 1_000);
} else if (mode === 'large') {
  process.stdout.write('x'.repeat(4096));
} else {
  const input = (await Bun.stdin.json()) as {
    operationId: string;
    op: string;
    remote?: string;
    repo?: { host: string; path: string };
    selector?: { repo: { host: string; path: string } };
    ref?: { repo: { host: string; path: string }; number: number };
    revision?: string;
    at?: { kind: string; name?: string };
  };
  if (mode === 'branch-heads') {
    // A forge whose branches' heads are the JSON map in the file `--heads` names, read anew
    // on each call so a test can move a head: `checks.commit` answers for the branch `at`
    // names, `main` for the default branch, with no checks and nothing required.
    const heads = JSON.parse(
      readFileSync(args[args.indexOf('--heads') + 1] ?? '', 'utf8')
    ) as Record<string, string>;
    const branch = input.at?.kind === 'branch' ? (input.at.name ?? '') : 'main';
    const none = {
      state: 'none',
      counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
    };
    const value =
      input.op === 'resolve'
        ? {
            kind: 'resolved',
            forge: 'test',
            repo: { host: 'forge.example', path: 'a/b' },
            plugin: { name, version: '1.0.0' },
          }
        : {
            repo: input.repo,
            branch,
            revision: heads[branch],
            units: [],
            summary: none,
            required: { units: [], summary: none },
          };
    process.stdout.write(
      JSON.stringify({ operationId: input.operationId, ok: true, result: { op: input.op, value } })
    );
    process.exit(0);
  }
  if (mode === 'checks') {
    // A forge with repository a/b whose pull request N has head `head-N`: `checks.state`
    // answers for the pull request and commit it was asked about.
    const value =
      input.op === 'resolve'
        ? {
            kind: 'resolved',
            forge: 'test',
            repo: { host: 'forge.example', path: 'a/b' },
            plugin: { name, version: '1.0.0' },
          }
        : {
            ref: input.ref,
            revision: input.revision ?? `head-${String(input.ref?.number)}`,
            units: [],
            summary: {
              state: 'none',
              counts: { total: 0, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 },
            },
            required: null,
          };
    process.stdout.write(
      JSON.stringify({ operationId: input.operationId, ok: true, result: { op: input.op, value } })
    );
    process.exit(0);
  }
  if (mode === 'no-login') {
    // A plugin that declares no variable, reads its own login and finds none.
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'no_credential', message: 'not logged in' },
      })
    );
    process.exit(1);
  }
  if (mode === 'access') {
    // A forge that accepts only the token `accepted`, and has no repository `missing/repo`.
    // It answers the check's reads and nothing else.
    const answer = (body: object) =>
      process.stdout.write(JSON.stringify({ operationId: input.operationId, ...body }));
    if (input.op === 'resolve') {
      answer({
        ok: true,
        result: {
          op: 'resolve',
          value: {
            kind: 'resolved',
            forge: 'test',
            repo: { host: 'forge.example', path: 'a/b' },
            plugin: { name, version: '1.0.0' },
          },
        },
      });
      process.exit(0);
    }
    if (input.op !== 'pr.view') process.exit(9);
    if (input.selector?.repo.path === 'missing/repo') {
      answer({ ok: false, error: { kind: 'not_found', message: 'Not Found' } });
      process.exit(1);
    }
    if (process.env.ARCHON_FORGE_TOKEN !== 'accepted') {
      answer({ ok: false, error: { kind: 'authorization', message: 'Bad credentials' } });
      process.exit(1);
    }
    answer({ ok: true, result: { op: 'pr.view', value: null } });
    process.exit(0);
  }
  if (mode === 'credentialed-error') {
    // A forge that resolves every remote and refuses every credentialed read with vendor text
    // that also repeats the credential it was given.
    const value = {
      kind: 'resolved',
      forge: 'test',
      repo: { host: 'forge.example', path: 'a/b' },
      plugin: { name, version: '1.0.0' },
    };
    process.stdout.write(
      JSON.stringify(
        input.op === 'resolve'
          ? { operationId: input.operationId, ok: true, result: { op: 'resolve', value } }
          : {
              operationId: input.operationId,
              ok: false,
              error: {
                kind: 'forge_error',
                message: `vendor-text-sentinel, token ${process.env.ARCHON_FORGE_TOKEN ?? 'none'}`,
              },
            }
      )
    );
    process.exit(input.op === 'resolve' ? 0 : 1);
  }
  if (mode === 'normalized-resolve') {
    // Released GitHub resolvers use URL.host, which removes HTTPS's default port.
    const url = input.remote ? new URL(input.remote) : undefined;
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: true,
        result: url
          ? {
              op: 'resolve',
              value: {
                kind: 'resolved',
                forge: 'test',
                repo: { host: url.host, path: 'team/repo' },
                plugin: { name, version: '1.0.0' },
              },
            }
          : { op: input.op, value: { repo: input.repo, labels: [] } },
      })
    );
    process.exit(0);
  }
  // Answers like `ok`, below, and reports a problem that did not stop it.
  if (mode === 'degraded') process.stderr.write('cache not updated\n');
  if (mode === 'cache-dir') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'forge_error', message: process.env.ARCHON_FORGE_CACHE_DIR ?? 'absent' },
      })
    );
    process.exit(1);
  }
  if (mode === 'github-origin' || mode === 'other-origin') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'forge_error', message: process.env.GITHUB_URL ?? 'absent' },
      })
    );
    process.exit(1);
  }
  if (mode === 'remote-error') {
    // A forge's error can repeat the password apart from the address, as git's do.
    const password = input.remote ? new URL(input.remote).password : '';
    process.stderr.write(`cannot read ${input.remote}; password ${password} refused`);
    process.exit(7);
  }
  if (mode === 'token-error') {
    process.stderr.write(
      `failed with ${process.env.ARCHON_FORGE_TOKEN} at https://plugin-user:url-secret@forge.example/a/b`
    );
    process.exit(7);
  }
  if (mode === 'wrong-resolve') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: true,
        result: {
          op: 'resolve',
          value: {
            kind: 'resolved',
            forge: 'test',
            repo: { host: 'other.example', path: 'a/b' },
            plugin: { name: 'test', version: '1.0.0' },
          },
        },
      })
    );
  } else if (mode === 'malformed') process.stdout.write('{');
  else if (mode === 'structured-error') {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: false,
        error: { kind: 'forge_error', message: 'réfusé' },
      })
    );
    process.exit(1);
  } else {
    process.stdout.write(
      JSON.stringify({
        operationId: input.operationId,
        ok: true,
        result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
      })
    );
  }
}
