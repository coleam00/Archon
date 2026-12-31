import { spawnSync } from 'node:child_process';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { providerRegistry } from '@archon/providers';
import { loadConfig } from '@archon/core/config/config-loader';
import { getProjectStoragePaths } from '@archon/paths';
import { canonicalPath } from '@archon/paths/canonical-path';
import { stateDocumentNameSchema } from '@archon/workflows/state-document-store';
import { stateCommand, type StateCommandOptions } from './state';
import {
  createScratchWorkflowStore,
  createInMemoryWorkflowHostStore,
} from '../test-support/workflow-store';
import { cliHostWriters } from '../utils/cli-host-writers';

const track = trackTempRoots();
const project = { kind: 'project', key: 'owner/repo' } as const;
const priorEnv = { ...process.env };
afterEach(() => {
  process.env = { ...priorEnv };
});
async function fixture() {
  const root = track(mkdtempSync(join(tmpdir(), 'state-cli-')));
  process.env.ARCHON_HOME = join(root, 'home');
  const records = createInMemoryWorkflowHostStore();
  const store = await createScratchWorkflowStore(track, records);
  const workflowHost = {
    records,
    deps: {
      store,
      providers: providerRegistry,
      loadConfig,
      getAgentProvider: (): never => {
        throw new Error('No provider');
      },
    },
  };
  const host = { ...workflowHost, writers: cliHostWriters(workflowHost) };
  const output: unknown[] = [];
  const run = await store.createWorkflowRun({ workflow_name: 'state', user_message: '' });
  await store.updateWorkflowRun(run.id, {
    output_root: getProjectStoragePaths({ kind: 'repo', owner: 'owner', repo: 'repo' }).root,
  });
  const env = {
    WORKFLOW_ID: run.id,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: run.id, path: 'review/commit' }),
  };
  const invoke = (
    op: string,
    input = '',
    flags: Partial<Omit<StateCommandOptions, 'cwd'>> = {},
    override: NodeJS.ProcessEnv = env,
    args = ['review/123']
  ) =>
    stateCommand(
      host,
      op,
      args,
      { cwd: root, ...flags },
      {
        env: override,
        readInput: async () => input,
        write: async value => {
          output.push(value);
        },
        storeKind: 'sqlite',
      }
    );
  return { invoke, output, store, run, env, host, root };
}
test('JSON commands preserve run attribution, audit, CAS and tombstone recreation', async () => {
  const { invoke, output } = await fixture();
  expect(await invoke('get')).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: project,
    name: 'review/123',
    revision: 0,
    value: null,
    lease: null,
  });
  expect(await invoke('put', '{"seen":[]}', { ifRevision: '0' })).toBe(0);
  expect(output.at(-1)).toMatchObject({
    revision: 1,
    writer: { kind: 'run', nodePath: 'review/commit' },
  });
  expect(await invoke('put', '{}', { ifRevision: '0' })).toBe(3);
  expect(await invoke('patch', '{"ops":[{"op":"append","path":"/seen","value":123}]}')).toBe(0);
  expect(await invoke('get')).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: project,
    name: 'review/123',
    revision: 2,
    value: { seen: [123] },
    lease: null,
  });
  expect(await invoke('log', '', { limit: '1' })).toBe(0);
  expect(output.at(-1)).toMatchObject({
    scope: project,
    revisions: [{ revision: 2, operation: { op: 'patch' }, writer: { kind: 'run' } }],
  });
  expect(await invoke('delete', '', { ifRevision: '2' })).toBe(0);
  expect(await invoke('put', '{}', { ifRevision: '3' })).toBe(0);
});
test('a run takes a lease in its write, another run is refused until the holder ends', async () => {
  const { invoke, output, store, run } = await fixture();
  expect(await invoke('get', '', { lease: true })).toBe(1);
  expect(await invoke('put', '{}', { ifRevision: '0', lease: true, releaseLease: true })).toBe(1);
  expect(await invoke('put', '{"stage":"next"}', { ifRevision: '0', lease: true })).toBe(0);
  const lease = { runId: run.id, nodePath: 'review/commit', live: true };
  expect(output.at(-1)).toMatchObject({ revision: 1, lease });
  const other = await store.createWorkflowRun({ workflow_name: 'state', user_message: '' });
  await store.updateWorkflowRun(other.id, {
    output_root: getProjectStoragePaths({ kind: 'repo', owner: 'owner', repo: 'repo' }).root,
  });
  const otherEnv = {
    WORKFLOW_ID: other.id,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: other.id, path: 'claim' }),
  };
  const ops = '{"ops":[{"op":"set","path":"/stage","value":"taken"}]}';
  expect(await invoke('patch', ops, { lease: true }, otherEnv)).toBe(3);
  expect(output.at(-1)).toMatchObject({ code: 3, error: expect.stringContaining(run.id) });
  // A write that changes no lease is not fenced.
  expect(await invoke('patch', ops, {}, otherEnv)).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 2, lease });
  expect(
    await invoke('put', '{}', { ifRevision: '2', lease: true, project: 'owner/repo' }, {})
  ).toBe(1);
  expect(output.at(-1)).toMatchObject({
    error: '--lease and --release-lease are only valid inside a run',
  });
  await store.updateWorkflowRun(run.id, { status: 'running' });
  await store.completeWorkflowRun(run.id, { duration_ms: 0 });
  expect(await invoke('get', '', {}, otherEnv)).toBe(0);
  expect(output.at(-1)).toMatchObject({ lease: { runId: run.id, live: false } });
  expect(await invoke('patch', ops, { ifRevision: '2', lease: true }, otherEnv)).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 3, lease: { runId: other.id, live: true } });
  expect(await invoke('put', '{}', { ifRevision: '3', releaseLease: true }, otherEnv)).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 4, lease: null });
});
test('--held fences a write to the lease holder, and claim takes the first claimable document', async () => {
  const { invoke, output, store, run, host, root } = await fixture();
  const other = await store.createWorkflowRun({ workflow_name: 'state', user_message: '' });
  await store.updateWorkflowRun(other.id, {
    output_root: getProjectStoragePaths({ kind: 'repo', owner: 'owner', repo: 'repo' }).root,
  });
  const otherEnv = {
    WORKFLOW_ID: other.id,
    ARCHON_NODE_EXECUTION: JSON.stringify({ runId: other.id, path: 'claim' }),
  };
  const ops = '{"ops":[{"op":"set","path":"/stage","value":"done"}]}';
  expect(await invoke('put', '{"stage":"next"}', { ifRevision: '0', lease: true })).toBe(0);
  expect(await invoke('patch', ops, { held: true }, otherEnv)).toBe(3);
  expect(output.at(-1)).toEqual({
    ok: false,
    code: 3,
    reason: 'lease_not_held',
    error: expect.stringContaining(run.id),
  });
  expect(await invoke('delete', '', { held: true }, otherEnv)).toBe(3);
  expect(await invoke('patch', ops, { held: true, ifRevision: '9' })).toBe(3);
  expect(output.at(-1)).toMatchObject({ reason: 'revision_moved' });
  expect(await invoke('patch', ops, { held: true, project: 'owner/repo' }, {})).toBe(1);
  expect(output.at(-1)).toMatchObject({ error: '--held is only valid inside a run' });
  expect(await invoke('get', '', { held: true })).toBe(1);
  expect(await store.listStateRevisions(project, 'review/123')).toHaveLength(1);
  expect(await invoke('patch', ops, { held: true })).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 2, value: { stage: 'done' } });

  const claim = (input: string, env: NodeJS.ProcessEnv) =>
    stateCommand(
      host,
      'claim',
      [],
      { cwd: root },
      {
        env,
        readInput: async () => input,
        write: async value => {
          output.push(value);
        },
      }
    );
  await store.putStateDocument({
    scope: project,
    name: 'review/free',
    value: { n: 1 },
    ifRevision: 0,
    writer: { kind: 'surface', via: 'cli' },
  });
  const leased = { name: 'review/123', ifRevision: 2 };
  const candidates = [leased, { name: 'review/free', ifRevision: 1 }];
  expect(await claim(JSON.stringify(candidates), otherEnv)).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: project,
    claimed: expect.objectContaining({
      name: 'review/free',
      revision: 2,
      value: { n: 1 },
      operation: { op: 'claim' },
      lease: expect.objectContaining({ runId: other.id, nodePath: 'claim', live: true }),
    }),
    skipped: [
      {
        name: 'review/123',
        reason: 'lease_held',
        holder: { runId: run.id, nodePath: 'review/commit', takenAt: expect.any(String) },
      },
    ],
  });
  expect(await claim(JSON.stringify([leased]), otherEnv)).toBe(2);
  expect(output.at(-1)).toMatchObject({ claimed: null, skipped: [{ reason: 'lease_held' }] });
  expect(await claim('[{"name":"review/123"}]', otherEnv)).toBe(1);
  expect(await claim(JSON.stringify([leased]), {})).toBe(1);
  expect(output.at(-1)).toMatchObject({ error: 'state claim is only valid inside a run' });
});
test('get on a deleted document returns the revision a recreating put must name', async () => {
  const { invoke, output } = await fixture();
  expect(await invoke('put', '{"a":1}', { ifRevision: '0' })).toBe(0);
  expect(await invoke('delete', '', { ifRevision: '1' })).toBe(0);
  expect(await invoke('get')).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: project,
    name: 'review/123',
    revision: 2,
    value: null,
    lease: null,
    deleted: true,
  });
  const { revision } = output.at(-1) as { revision: number };
  expect(await invoke('put', '{"a":2}', { ifRevision: String(revision) })).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 3, value: { a: 2 } });
});
test('get reports one moment when another run creates the document while it reads', async () => {
  const { invoke, output, store } = await fixture();
  // Whichever read comes first, the document is created right after it.
  const create = async (): Promise<void> => {
    if ((await original.listStateRevisions(project, 'review/123')).length > 0) return;
    await original.putStateDocument({
      scope: project,
      name: 'review/123',
      value: ['theirs'],
      ifRevision: 0,
      writer: { kind: 'surface', via: 'cli' },
    });
  };
  const original = { ...store };
  store.getStateDocument = async (scope, name) => {
    const row = await original.getStateDocument(scope, name);
    await create();
    return row;
  };
  store.listStateRevisions = async (scope, name, options) => {
    const rows = await original.listStateRevisions(scope, name, options);
    await create();
    return rows;
  };
  expect(await invoke('get')).toBe(0);
  const read = output.at(-1) as { revision: number };
  expect(read).toMatchObject({ revision: 0, value: null });
  expect(read).not.toHaveProperty('deleted');
  // So a creating write from what was read is refused instead of replacing theirs.
  expect(await invoke('put', '["mine"]', { ifRevision: String(read.revision) })).toBe(3);
});
test('mismatched store, absent project and invalid identity refuse without writes', async () => {
  const { invoke, output, store, env } = await fixture();
  expect(await invoke('put', '{}', { ifRevision: '0' }, { ...env, WORKFLOW_ID: 'missing' })).toBe(
    5
  );
  expect(output.at(-1)).toMatchObject({
    error: expect.stringContaining('different store than the engine: sqlite'),
    code: 5,
  });
  expect(
    await invoke(
      'put',
      '{}',
      { ifRevision: '0' },
      { ...env, ARCHON_NODE_EXECUTION: JSON.stringify({ runId: 'wrong', path: 'commit' }) }
    )
  ).toBe(1);
  for (const identity of [undefined, '', '{', '{"runId":"x"}']) {
    const { ARCHON_NODE_EXECUTION: _, ...withoutIdentity } = env;
    expect(
      await invoke(
        'put',
        '{}',
        { ifRevision: '0' },
        identity === undefined
          ? withoutIdentity
          : { ...withoutIdentity, ARCHON_NODE_EXECUTION: identity }
      )
    ).toBe(1);
    expect(output.at(-1)).toMatchObject({
      error: 'WORKFLOW_ID requires ARCHON_NODE_EXECUTION as JSON with runId and path',
    });
  }
  const unscoped = await store.createWorkflowRun({ workflow_name: 'state', user_message: '' });
  expect(
    await invoke(
      'put',
      '{}',
      { ifRevision: '0' },
      {
        WORKFLOW_ID: unscoped.id,
        ARCHON_NODE_EXECUTION: JSON.stringify({ runId: unscoped.id, path: 'commit' }),
      }
    )
  ).toBe(1);
  expect(output.at(-1)).toMatchObject({ error: 'The run has no resolvable project root' });
  expect(
    await invoke(
      'put',
      '{"shared":true}',
      { ifRevision: '0', install: true },
      {
        WORKFLOW_ID: unscoped.id,
        ARCHON_NODE_EXECUTION: JSON.stringify({ runId: unscoped.id, path: 'commit' }),
      }
    )
  ).toBe(0);
  expect(output.at(-1)).toMatchObject({ scope: { kind: 'install' }, revision: 1 });
  expect(await store.getStateDocument({ kind: 'install' }, 'review/123')).toMatchObject({
    revision: 1,
    value: { shared: true },
    writer: { kind: 'run', runId: unscoped.id, nodePath: 'commit' },
  });
  expect(await store.listStateRevisions(project, 'review/123')).toEqual([]);
});
test('usage, cap and patch errors have distinct codes and write nothing', async () => {
  const { invoke, output, store } = await fixture();
  expect(await invoke('put', '{}')).toBe(1);
  expect(await invoke('put', '{}', { ifRevision: '-1' })).toBe(1);
  expect(await invoke('put', JSON.stringify('x'.repeat(65536)), { ifRevision: '0' })).toBe(4);
  expect(await invoke('patch', '{')).toBe(4);
  expect(await invoke('patch', '{"ops":[{"op":"append","path":"bad","value":1}]}')).toBe(4);
  expect(output.at(-1)).toMatchObject({ ok: false, code: 4 });
  expect(
    await invoke(
      'patch',
      '{"ops":[{"op":"set","path":"/a","value":1},{"op":"append","path":"/a","value":2}]}'
    )
  ).toBe(4);
  expect(await store.listStateRevisions(project, 'review/123')).toEqual([]);
});
test('a refused name is answered with the name and the rule of its schema', async () => {
  const { invoke, output, store, env } = await fixture();
  for (const name of ['review/Fix_Login', 'Bad Name', 'review//1', '', 'x'.repeat(201)]) {
    const rule = stateDocumentNameSchema.safeParse(name).error?.issues[0]?.message;
    expect(rule).toContain('1 to 200 characters of [a-z0-9._-]');
    const refusal = { ok: false, error: `Invalid document name '${name}': ${rule}`, code: 1 };
    expect(await invoke('get', '', {}, env, [name])).toBe(1);
    expect(output.at(-1)).toEqual(refusal);
    expect(await invoke('put', '{}', { ifRevision: '0' }, env, [name])).toBe(1);
    expect(output.at(-1)).toEqual(refusal);
  }
  expect(await store.listStateDocuments(project)).toEqual([]);
});
test('a refused flag value is answered with the flag and what it accepts', async () => {
  const { invoke, output, env } = await fixture();
  const refusal = async (op: string, flags: Partial<StateCommandOptions>, args?: string[]) => {
    expect(await invoke(op, '{}', flags, env, args)).toBe(1);
    return (output.at(-1) as { error: string }).error;
  };
  expect(await refusal('list', { prefix: 'Bad X' }, [])).toStartWith(
    "Invalid --prefix 'Bad X': expected at most 200 characters of [a-z0-9._-] and slashes"
  );
  expect(await refusal('log', { limit: '0' })).toBe("Invalid --limit '0': expected at least 1");
  for (const limit of ['ten', '0x10', '1e1', ' 5'])
    expect(await refusal('log', { limit })).toBe(
      `--limit <n> takes a whole number, not '${limit}'.`
    );
  expect(await refusal('put', { ifRevision: '-1' })).toBe(
    "Invalid --if-revision '-1': expected a whole number"
  );
  expect(await refusal('put', { ifRevision: '9007199254740993' })).toStartWith(
    "Invalid --if-revision '9007199254740993': "
  );
});
test('a refused value says what is wrong with it and never repeats it', async () => {
  const { invoke, output, store } = await fixture();
  expect(await invoke('put', 'null', { ifRevision: '0' })).toBe(4);
  expect(output.at(-1)).toEqual({
    ok: false,
    error:
      "Cannot put 'review/123': a state document cannot hold null; `archon state delete` removes one",
    code: 4,
  });
  expect(await invoke('put', '{"secret":1e999}', { ifRevision: '0' })).toBe(1);
  expect(output.at(-1)).toEqual({
    ok: false,
    error: 'Invalid value on stdin: expected a JSON value whose numbers are finite',
    code: 1,
  });
  expect(await store.listStateRevisions(project, 'review/123')).toEqual([]);
});
test('stored data that does not parse is not blamed on the arguments or the input', async () => {
  const { invoke, output, store } = await fixture();
  for (const damaged of [
    () => stateDocumentNameSchema.parse('Stored Name'),
    () => JSON.parse('{'),
  ]) {
    const read = spyOn(store, 'listStateRevisions').mockImplementation(async () => {
      damaged();
      return [];
    });
    expect(await invoke('get')).toBe(1);
    read.mockRestore();
    expect(output.at(-1)).toEqual({
      ok: false,
      error: 'Archon could not read its own stored data',
      code: 1,
    });
  }
  expect(await invoke('put', '{', { ifRevision: '0' })).toBe(1);
  expect(output.at(-1)).toEqual({ ok: false, error: 'Invalid JSON input', code: 1 });
});
test('an operator write records the CLI surface in the registered folder project', async () => {
  const { host, root, output } = await fixture();
  // Registration stores the canonical path; the operator's cwd may be a symlink or,
  // on Windows, the 8.3 short name the runner's temp directory already uses.
  const folder = join(root, 'ops');
  mkdirSync(folder);
  const alias = process.platform === 'win32' ? folder : join(root, 'ops-alias');
  if (alias !== folder) symlinkSync(folder, alias);
  await host.records.codebases.createCodebase({
    name: 'Ops',
    default_cwd: await canonicalPath(folder),
    kind: 'folder',
  });
  expect(
    await stateCommand(
      host,
      'put',
      ['ledger'],
      { cwd: alias, ifRevision: '0' },
      {
        env: {},
        readInput: async () => '{}',
        write: async row => {
          output.push(row);
        },
      }
    )
  ).toBe(0);
  expect(output.at(-1)).toMatchObject({ writer: { kind: 'surface', via: 'cli' } });
  expect(
    (await host.deps.store.getStateDocument({ kind: 'project', key: '_folder/ops' }, 'ledger'))
      ?.revision
  ).toBe(1);
});

test('JSON input keeps own prototype keys and enforces their size', async () => {
  const { invoke, output } = await fixture();
  const source = '{"__proto__":{"kept":true},"nested":[{"__proto__":null}]}';
  expect(await invoke('put', source, { ifRevision: '0' })).toBe(0);
  expect(await invoke('get')).toBe(0);
  expect(output.at(-1)).toMatchObject({ value: JSON.parse(source) });
  expect(await invoke('patch', `{"ops":[{"op":"set","path":"/added","value":${source}}]}`)).toBe(0);
  expect(output.at(-1)).toMatchObject({
    value: { ...JSON.parse(source), added: JSON.parse(source) },
  });
  const oversized = `{"__proto__":"${'x'.repeat(65536)}"}`;
  expect(await invoke('put', oversized, { ifRevision: '2' })).toBe(4);
  expect(await invoke('patch', `{"ops":[{"op":"set","path":"/large","value":${oversized}}]}`)).toBe(
    4
  );
  expect(await invoke('log')).toBe(0);
  expect((output.at(-1) as { revisions: unknown[] }).revisions).toHaveLength(2);
});

test('operator state from a folder descendant inside Git belongs only to the folder', async () => {
  const { host, root } = await fixture();
  expect(spawnSync('git', ['init', '-q', root]).status).toBe(0);
  await host.records.codebases.createCodebase({
    name: 'owner/repo',
    default_cwd: await canonicalPath(root),
    kind: 'repo',
  });
  const folder = join(root, 'ops');
  const descendant = join(folder, 'deep');
  mkdirSync(descendant, { recursive: true });
  await host.records.codebases.createCodebase({
    name: 'Ops',
    default_cwd: await canonicalPath(folder),
    kind: 'folder',
  });
  expect(
    await stateCommand(
      host,
      'put',
      ['ledger'],
      { cwd: descendant, ifRevision: '0' },
      {
        env: {},
        readInput: async () => '{"approved":true}',
        write: async () => undefined,
      }
    )
  ).toBe(0);
  expect(
    await host.deps.store.getStateDocument({ kind: 'project', key: '_folder/ops' }, 'ledger')
  ).toMatchObject({
    revision: 1,
    value: { approved: true },
  });
  expect(await host.deps.store.getStateDocument(project, 'ledger')).toBeNull();
});

test('a patch that names a stale revision exits 3 and writes nothing', async () => {
  const { invoke, output, store } = await fixture();
  expect(await invoke('put', '{"owner":"a"}', { ifRevision: '0' })).toBe(0);
  expect(await invoke('patch', '{"ops":[{"op":"set","path":"/owner","value":"b"}]}')).toBe(0);
  expect(
    await invoke('patch', '{"ops":[{"op":"set","path":"/owner","value":"c"}]}', {
      ifRevision: '1',
    })
  ).toBe(3);
  expect(output.at(-1)).toMatchObject({ ok: false, code: 3 });
  expect(
    await invoke('patch', '{"ops":[{"op":"set","path":"/owner","value":"c"}]}', {
      ifRevision: '2',
    })
  ).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 3, operation: { ifRevision: 2 } });
  expect(await store.listStateRevisions(project, 'review/123')).toHaveLength(3);
});

test('install scope is separate from the run project and keeps run attribution', async () => {
  const { invoke, output, store, run } = await fixture();
  expect(await invoke('put', '"install"', { ifRevision: '0', install: true })).toBe(0);
  expect(output.at(-1)).toMatchObject({
    scope: { kind: 'install' },
    writer: { kind: 'run', runId: run.id },
  });
  expect(await invoke('get')).toBe(0);
  expect(output.at(-1)).toMatchObject({ scope: project, revision: 0, value: null });
  expect((await store.getStateDocument({ kind: 'install' }, 'review/123'))?.value).toBe('install');
  expect(await invoke('get', '', { project: 'other/repo' })).toBe(1);
  expect(output.at(-1)).toMatchObject({ error: expect.stringContaining('outside a run') });
});

test('--project addresses a renamed project by its new name, ID or key, and refuses ambiguous text', async () => {
  const { invoke, output, store, host, root } = await fixture();
  const { codebases } = host.records;
  const add = (name: string) =>
    codebases.createCodebase({ name, default_cwd: join(root, name.replace('/', '-')) });
  await add('acme/old');
  await add('acme/api');
  const [first, second] = await codebases.listCodebaseClaims();
  if (!first || !second) throw new Error('The projects are missing');
  const key = { kind: 'project', key: 'acme/old' } as const;
  first.name = 'acme/new';
  for (const spec of ['acme/new', first.id, 'acme/old']) {
    expect(await invoke('get', '', { project: spec }, {})).toBe(0);
    expect(output.at(-1)).toMatchObject({ scope: key });
  }
  second.name = 'acme/old';
  expect(await invoke('put', '{}', { project: 'acme/old', ifRevision: '0' }, {})).toBe(1);
  const refusal = JSON.stringify(output.at(-1));
  for (const { id } of [first, second]) expect(refusal).toContain(id);
  expect(await store.getStateDocument(key, 'review/123')).toBeNull();
});
test('outside a run, --project and --install address scopes without the cwd', async () => {
  const { host, root, output, store } = await fixture();
  const call = (
    op: string,
    flags: Partial<Omit<StateCommandOptions, 'cwd'>>,
    input = '',
    name = 'notes/a'
  ) =>
    stateCommand(
      host,
      op,
      op === 'list' ? [] : [name],
      { cwd: root, ...flags },
      {
        env: {},
        readInput: async () => input,
        write: async value => {
          output.push(value);
        },
      }
    );
  expect(await call('put', { project: 'acme/widgets', ifRevision: '0' }, '{"n":1}')).toBe(0);
  expect(output.at(-1)).toMatchObject({ writer: { kind: 'surface', via: 'cli' } });
  expect(
    (await store.getStateDocument({ kind: 'project', key: 'acme/widgets' }, 'notes/a'))?.value
  ).toEqual({ n: 1 });
  expect(await call('list', { project: 'acme/widgets', prefix: 'notes/' })).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: { kind: 'project', key: 'acme/widgets' },
    documents: [
      {
        name: 'notes/a',
        revision: 1,
        updatedAt: expect.any(String),
        writer: { kind: 'surface', via: 'cli' },
        lease: null,
        deleted: false,
      },
    ],
  });
  expect(
    await call('put', { project: 'acme/widgets', ifRevision: '0' }, '{"n":2}', 'notes/b')
  ).toBe(0);
  expect(await call('delete', { project: 'acme/widgets' }, '', 'notes/b')).toBe(0);
  expect(await call('list', { project: 'acme/widgets', prefix: 'notes/', values: true })).toBe(0);
  expect(output.at(-1)).toEqual({
    scope: { kind: 'project', key: 'acme/widgets' },
    documents: [{ name: 'notes/a', revision: 1, value: { n: 1 }, lease: null }],
  });
  expect(await call('get', { project: 'acme/widgets', values: true })).toBe(1);
  expect(await call('list', { install: true })).toBe(0);
  expect(output.at(-1)).toEqual({ scope: { kind: 'install' }, documents: [] });
  // A one-segment key is the install scope's storage key, never a project.
  for (const project of ['_install', 'nosuch', 'My typo']) {
    expect(await call('get', { project })).toBe(1);
    expect(JSON.stringify(output.at(-1))).toContain(`No project matches '${project}'.`);
  }
  expect(await call('get', { project: 'x', install: true })).toBe(1);
});

test('--raw reads and writes a text value as is', async () => {
  const { invoke, output, host, env, root } = await fixture();
  const text = '# Notes\n\n- "quoted" line\n';
  expect(await invoke('put', text, { ifRevision: '0', raw: true })).toBe(0);
  expect(output.at(-1)).toMatchObject({ revision: 1, value: text });
  const printed: string[] = [];
  const get = () =>
    stateCommand(
      host,
      'get',
      ['review/123'],
      { cwd: root, raw: true },
      {
        env,
        write: async value => {
          output.push(value);
        },
        writeRaw: async value => {
          printed.push(value);
        },
      }
    );
  expect(await get()).toBe(0);
  expect(printed).toEqual([text]);
  expect(await invoke('put', '{"not":"text"}', { ifRevision: '1' })).toBe(0);
  expect(await get()).toBe(4);
  expect(printed).toHaveLength(1);
  expect(await invoke('log', '', { raw: true })).toBe(1);
});
