// @archon-test-isolated
import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileAsync } from '@archon/git';
import { projectKeyForCodebase } from '@archon/paths';
import { publishArchonCliCommand } from '@archon/paths/cli-command';
import { trackTempRoots } from '@archon/paths/test-utils';
import { dryRunResultSchema } from '@archon/workflows/dry-run';
import type { IWorkflowStore } from '@archon/workflows/store';
import { captureCli, captureWorkflowCommand } from '../test-support/command';

const track = trackTempRoots();

// `DATABASE_URL` in `shared` names a server that is not there: the call must not open the
// install's database, which on a PostgreSQL install that variable selects.
const WORKFLOW = `name: remember
description: Steps write a state document and a later one reads it
nodes:
  - id: write
    runtime: bun
    script: |
      import { emit, refuse, state } from 'archon:script';
      const first = state.put('review/ledger', { seen: [7] }, { ifRevision: 0, lease: 'take' });
      if (!first.ok) refuse(first.conflict);
      else {
        const stale = state.put('review/ledger', { seen: [] }, { ifRevision: 0 });
        const held = state.put('review/ledger', { seen: [7, 8] }, { ifRevision: 1, held: true });
        emit({ stale: stale.ok ? 'written' : stale.conflict, held: held.ok });
      }
  - id: shared
    depends_on: [write]
    bash: |
      echo '"dry"' | DATABASE_URL=postgres://127.0.0.1:1/none archon state put review/ledger --install --if-revision 0
  - id: update
    depends_on: [shared]
    runtime: bun
    script: |
      import { emit, state } from 'archon:script';
      const { revision } = state.update('review/ledger', ({ seen }) => ({ seen: [...seen, 9] }));
      let none = 'written';
      try { state.update('review/none', () => null); } catch (error) { none = error.message; }
      emit({ revision, none });
  - id: read
    depends_on: [update]
    runtime: bun
    script: |
      import { emit, state } from 'archon:script';
      const { revision, value } = state.get('review/ledger');
      emit({ revision, value });
`;

const FIXTURES = {
  written: `fixture:
  outputs: { read: '{"revision":2,"value":{"seen":[7,8]}}' }
exec-code: true
shared: stubbed
update: stubbed
`,
  seeded: `fixture:
  state:
    review/ledger: { seen: [1] }
  outputs: { read: '{"revision":1,"value":{"seen":[1]}}' }
exec-code: true
write: stubbed
shared: stubbed
update: stubbed
`,
  moved: `fixture:
  expect: failed
  fail-node: write
  state:
    review/ledger: { seen: [1] }
exec-code: true
`,
};

test('scripts keep state for one dry run or fixture, by the rules of a run and apart from the install', async () => {
  const root = await realpath(track(await mkdtemp(join(tmpdir(), 'dry-run-state-'))));
  const project = join(root, 'project');
  const home = join(root, 'home');
  const folder = join(project, '.archon', 'workflows', 'remember');
  await mkdir(join(folder, 'fixtures'), { recursive: true });
  await mkdir(home);
  await writeFile(join(folder, 'remember.yaml'), WORKFLOW);
  for (const [name, text] of Object.entries(FIXTURES))
    await writeFile(join(folder, 'fixtures', `${name}.stubs.yaml`), text);
  const git = (...args: string[]) => execFileAsync('git', args, { cwd: project });
  await git('init', '-q', '-b', 'main');
  await git('add', '-A');
  await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'start');

  // The nodes call this checkout's CLI, as they do when its own process entry starts them.
  const env: NodeJS.ProcessEnv = { ARCHON_HOME: home, WORKFLOW_ID: '', ARCHON_NODE_EXECUTION: '' };
  publishArchonCliCommand(env);
  const cli = (...args: string[]) => captureCli([...args, '--cwd', project], env);
  // The install holds the same name under both keys the simulated steps write to.
  const inInstall = async <T>(
    use: (store: IWorkflowStore) => Promise<T>
  ): Promise<T | undefined> => {
    let result: T | undefined;
    const run = await captureWorkflowCommand(home, async host => {
      result = await use(host.deps.store);
    });
    expect(run.status, run.output).toBe(0);
    return result;
  };
  const scopes = [
    { kind: 'project', key: projectKeyForCodebase(null, project) },
    { kind: 'install' },
  ] as const;
  const installState = () =>
    inInstall(store =>
      Promise.all(scopes.map(scope => store.listStateRevisions(scope, 'review/ledger')))
    );
  await inInstall(async store => {
    for (const scope of scopes)
      await store.putStateDocument({
        scope,
        name: 'review/ledger',
        value: 'install',
        ifRevision: 0,
        writer: { kind: 'surface', via: 'cli' },
      });
  });
  const before = await installState();
  expect(before).toMatchObject([[{ value: 'install' }], [{ value: 'install' }]]);

  const dryRun = await cli('workflow', 'dry-run', 'remember', '--exec-code', '--json');
  expect(dryRun.status, dryRun.output).toBe(0);
  const outputs = new Map(
    dryRunResultSchema
      .parse(JSON.parse(dryRun.stdout))
      .trace.map(entry => [entry.nodeId, entry.output])
  );
  expect(JSON.parse(outputs.get('write') ?? '')).toEqual({ stale: 'revision_moved', held: true });
  expect(JSON.parse(outputs.get('read') ?? '')).toEqual({
    revision: 3,
    value: { seen: [7, 8, 9] },
  });
  expect(JSON.parse(outputs.get('update') ?? '')).toEqual({
    revision: 3,
    none: expect.stringContaining('returned null'),
  });

  const fixtures = await cli('workflow', 'test', 'remember', '--json');
  expect(fixtures.status, fixtures.output).toBe(0);
  const report = JSON.parse(fixtures.stdout);
  expect(report).toMatchObject({ passed: 3, failed: 0 });
  // `moved` failed for the conflict its starting state makes, not for another reason.
  expect(
    report.results.flatMap((result: { nodeFailures: unknown[] }) => result.nodeFailures)
  ).toEqual([{ nodeId: 'write', reason: expect.stringContaining('revision_moved') }]);

  expect(await installState()).toEqual(before);
  expect(await readdir(join(home, 'temp'))).toEqual([]);
}, 60_000);
