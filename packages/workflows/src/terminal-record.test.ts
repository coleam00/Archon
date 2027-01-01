// @archon-test-isolated
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { mkdtemp, mkdir, realpath, rename, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { getArchonHome, getRunArtifactsDirForRoot } from '@archon/paths/archon-paths';
import { removeTempTree } from '@archon/paths/test-utils';
import { writeNodeArtifact } from './artifacts-index';
import { observeArtifactManifest } from './terminal-artifact-manifest';
import {
  terminalReason,
  buildLoopRounds,
  buildNodeOutcomes,
  buildRunNodeStates,
  buildRunSteps,
  buildTerminalRecord,
  getTerminalRecord,
  terminalArtifactsFor,
  type TerminalRecordEvent,
} from './terminal-record';
import type { NodeOutcome, NodeOutcomesListing } from './schemas/node-outcomes';
import { fanOutOutcome } from './schemas/fan-out-outcome';
import { finishNodeExecution, newNodeInvocation, startNodeExecution } from './node-execution';
import { serializeNodeStateRecord } from './node-record-serialization';
import {
  type ArtifactManifest,
  RUN_GRAPH_METADATA_KEY,
  WORKTREE_DISPOSITION_METADATA_KEY,
} from './schemas/terminal-record';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await removeTempTree(root);
});
async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'terminal-record-')));
  roots.push(root);
  return root;
}
const run = {
  id: 'run-1',
  status: 'failed' as const,
  outcome: null,
  completed_outcome: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  metadata: {
    [RUN_GRAPH_METADATA_KEY]: {
      node_ids: ['discover', 'build', 'report', 'untouched'],
      returns: 'discover',
    },
  },
};
function node(
  event_type: string,
  step_name: string,
  data: Record<string, unknown> = {}
): TerminalRecordEvent {
  return { event_type, step_name, data };
}

describe('terminal artifact observation', () => {
  it('retains plain discoveries and typed ownership using the actual file size', async () => {
    const root = await scratch();
    await mkdir(join(root, 'discoveries'));
    await writeFile(join(root, 'discoveries', 'finding.md'), 'discovery');
    const metadata = await writeNodeArtifact(
      root,
      {
        nodeId: 'review',
        outputType: 'findings',
        runId: 'run-1',
        producedAt: '2026-09-09T12:00:00.000Z',
      },
      'first'
    );
    await writeFile(join(root, metadata.path), 'updated content');
    const manifest = await observeArtifactManifest(root);
    expect(manifest.limitations).toEqual([]);
    expect(manifest.files).toContainEqual({ path: 'discoveries/finding.md', size: 9 });
    expect(manifest.files).toContainEqual({
      path: metadata.path.split(sep).join('/'),
      size: 15,
      metadata,
    });
  });

  it('exposes missing roots, corrupt or orphan metadata, and excluded file and directory links', async () => {
    const root = await scratch();
    const outside = await scratch();
    await mkdir(join(root, 'nodes'));
    await writeFile(join(outside, 'secret.md'), 'must not be read');
    await symlink(join(outside, 'secret.md'), join(root, 'linked.md'));
    await symlink(outside, join(root, 'linked-directory'));
    await symlink(join(outside, 'secret.md'), join(root, 'nodes', 'linked.meta.json'));
    await writeFile(join(root, 'nodes', 'bad.meta.json'), '{broken');
    await writeNodeArtifact(
      root,
      {
        nodeId: 'missing',
        outputType: 'findings',
        runId: 'run-1',
        producedAt: '2026-09-09T12:00:00.000Z',
      },
      'deleted'
    );
    await removeTempTree(join(root, 'nodes', 'missing.md'));
    const manifest = await observeArtifactManifest(root);
    expect(manifest.limitations).toEqual(
      expect.arrayContaining([
        { path: 'linked.md', kind: 'link_excluded' },
        { path: 'linked-directory', kind: 'link_excluded' },
        { path: 'nodes/linked.meta.json', kind: 'link_excluded' },
        { path: 'nodes/bad.meta.json', kind: 'invalid_metadata' },
        { path: 'nodes/missing.meta.json', kind: 'invalid_metadata' },
      ])
    );
    expect(manifest.files.map(file => file.path)).toEqual([
      'nodes/bad.meta.json',
      'nodes/missing.meta.json',
    ]);
    expect((await observeArtifactManifest(join(root, 'absent'))).limitations).toEqual([
      { path: '', kind: 'missing', code: 'ENOENT' },
    ]);
    expect((await observeArtifactManifest(null)).limitations).toEqual([
      { path: '', kind: 'root_unavailable' },
    ]);
    expect((await observeArtifactManifest(join(root, 'linked-directory'))).limitations).toEqual([
      { path: '', kind: 'link_excluded' },
    ]);
  });

  it('accepts storage aliases while excluding links below storage and rejecting foreign sidecars', async () => {
    const base = await scratch();
    const storage = join(base, 'storage');
    const alias = join(base, 'alias');
    const root = join(storage, 'artifacts', 'runs', 'run-1');
    await mkdir(root, { recursive: true });
    await symlink(storage, alias);
    await writeNodeArtifact(
      root,
      {
        nodeId: 'foreign',
        outputType: 'findings',
        runId: 'other-run',
        producedAt: '2026-09-09T12:00:00.000Z',
      },
      'foreign'
    );
    const manifest = await observeArtifactManifest(
      join(alias, 'artifacts', 'runs', 'run-1'),
      alias,
      'run-1'
    );
    expect(manifest.files).toContainEqual({ path: 'nodes/foreign.md', size: 7 });
    expect(manifest.limitations).toEqual([
      { path: 'nodes/foreign.meta.json', kind: 'invalid_metadata' },
    ]);
    await symlink(root, join(storage, 'linked-run'));
    expect((await observeArtifactManifest(join(alias, 'linked-run'), alias)).limitations).toEqual([
      { path: '', kind: 'link_excluded' },
    ]);
  });

  it.each(['link', 'replacement'] as const)(
    'rejects a sidecar %s between observation and open',
    async replacement => {
      const root = await scratch();
      const outside = await scratch();
      await mkdir(join(root, 'nodes'));
      const sidecar = join(root, 'nodes', 'swapped.meta.json');
      await writeFile(sidecar, '{}');
      const external = join(outside, 'secret');
      await writeFile(external, 'external contents');
      const realOpen = fsPromises.open;
      const intercepted = spyOn(fsPromises, 'open').mockImplementation(
        async (path, flags, mode) => {
          if (path === sidecar) {
            if (replacement === 'link') {
              await removeTempTree(sidecar);
              await symlink(external, sidecar);
            } else {
              await rename(external, sidecar);
            }
          }
          return realOpen(path, flags, mode);
        }
      );
      try {
        const manifest = await observeArtifactManifest(root);
        expect(manifest.limitations).toEqual([
          expect.objectContaining({ path: 'nodes/swapped.meta.json', kind: 'unreadable' }),
        ]);
        expect(manifest.files.every(file => file.metadata === undefined)).toBe(true);
      } finally {
        intercepted.mockRestore();
      }
    }
  );

  it.each(['dev', 'ino'] as const)(
    'does not read a replaced sidecar when distinct %s IDs round to the same number',
    async field => {
      const root = await scratch();
      const outside = await scratch();
      await mkdir(join(root, 'nodes'));
      const sidecar = join(root, 'nodes', 'swapped.meta.json');
      const external = join(outside, 'secret');
      await writeFile(sidecar, '{}');
      await writeFile(external, 'external contents');
      const observedId = 2n ** 54n;
      const replacementId = observedId + 1n;
      expect(Number(observedId)).toBe(Number(replacementId));

      const realLstat = fsPromises.lstat;
      const realOpen = fsPromises.open;
      let externalReads = 0;
      let observedSidecar = false;
      // Proxies retain the native overloads while changing only fixture identities.
      const statSpy = spyOn(fsPromises, 'lstat').mockImplementation(
        new Proxy(realLstat, {
          async apply(
            target,
            _receiver,
            args: Parameters<typeof realLstat>
          ): ReturnType<typeof realLstat> {
            const [path] = args;
            const stat = await target(...args);
            if (path === sidecar) {
              observedSidecar = true;
              Object.assign(stat, {
                dev: typeof stat.dev === 'bigint' ? 1n : 1,
                ino: typeof stat.ino === 'bigint' ? 1n : 1,
                [field]: typeof stat[field] === 'bigint' ? observedId : Number(observedId),
              });
            }
            return stat;
          },
        })
      );
      const openSpy = spyOn(fsPromises, 'open').mockImplementation(async (path, flags, mode) => {
        if (path !== sidecar) return realOpen(path, flags, mode);
        // Model an open following a replaced path when O_NOFOLLOW is unavailable.
        const handle = await realOpen(external, 'r');
        const realStat = handle.stat.bind(handle);
        spyOn(handle, 'stat').mockImplementation(
          new Proxy(realStat, {
            async apply(
              target,
              _receiver,
              args: Parameters<typeof realStat>
            ): ReturnType<typeof realStat> {
              const stat = await target(...args);
              return Object.assign(stat, {
                dev: typeof stat.dev === 'bigint' ? 1n : 1,
                ino: typeof stat.ino === 'bigint' ? 1n : 1,
                [field]: typeof stat[field] === 'bigint' ? replacementId : Number(replacementId),
              });
            },
          })
        );
        spyOn(handle, 'readFile').mockImplementation(async () => {
          externalReads++;
          throw new Error('Must not read the replaced sidecar');
        });
        return handle;
      });
      try {
        const manifest = await observeArtifactManifest(root);
        expect(observedSidecar).toBe(true);
        expect(externalReads).toBe(0);
        expect(manifest.limitations).toEqual([
          { path: 'nodes/swapped.meta.json', kind: 'unreadable', code: 'ESTALE' },
        ]);
      } finally {
        statSpy.mockRestore();
        openSpy.mockRestore();
      }
    }
  );

  it('distinguishes an unreadable directory listing from an empty inventory', async () => {
    const root = await scratch();
    const file = join(root, 'file');
    await writeFile(file, 'contents');
    expect((await observeArtifactManifest(file)).limitations).toEqual([
      { path: '', kind: 'unreadable', code: 'ENOTDIR' },
    ]);
  });

  it('does not walk node_modules or .git directories and records each as excluded', async () => {
    const root = await scratch();
    await writeFile(join(root, 'report.md'), 'report');
    await mkdir(join(root, 'evidence', 'app', 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(root, 'evidence', 'app', 'node_modules', 'pkg', 'index.js'), '');
    await mkdir(join(root, 'evidence', 'app', '.git'), { recursive: true });
    await writeFile(join(root, 'evidence', 'app', '.git', 'HEAD'), 'ref');
    const readdirSpy = spyOn(fsPromises, 'readdir');
    try {
      const manifest = await observeArtifactManifest(root);
      expect(manifest.files.map(file => file.path)).toEqual(['report.md']);
      expect(manifest.limitations).toEqual([
        { path: 'evidence/app/.git', kind: 'unsupported_entry', code: 'excluded_directory' },
        {
          path: 'evidence/app/node_modules',
          kind: 'unsupported_entry',
          code: 'excluded_directory',
        },
      ]);
      const walked = readdirSpy.mock.calls.map(([path]) => String(path));
      expect(walked).toContain(join(root, 'evidence', 'app'));
      expect(walked.some(path => /node_modules|\.git/.test(path))).toBe(false);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('stops at the entry limit and records the first entry it did not list', async () => {
    const root = await scratch();
    for (const name of ['a', 'b', 'c', 'd', 'e']) await writeFile(join(root, name), name);
    const manifest = await observeArtifactManifest(root, undefined, undefined, 3);
    expect(manifest.files.map(file => file.path)).toEqual(['a', 'b', 'c']);
    expect(manifest.limitations).toEqual([
      { path: 'd', kind: 'unsupported_entry', code: 'entry_limit' },
    ]);
  });

  it('stops the whole walk when the limit is reached inside a directory', async () => {
    const root = await scratch();
    await mkdir(join(root, 'a'));
    await mkdir(join(root, 'b'));
    for (const name of ['1', '2', '3']) await writeFile(join(root, 'a', name), name);
    await writeFile(join(root, 'b', 'later'), 'later');
    const manifest = await observeArtifactManifest(root, undefined, undefined, 3);
    expect(manifest.files.map(file => file.path)).toEqual(['a/1', 'a/2']);
    expect(manifest.limitations).toEqual([
      { path: 'a/3', kind: 'unsupported_entry', code: 'entry_limit' },
    ]);
  });

  it('counts directories toward the entry limit', async () => {
    const root = await scratch();
    for (const name of ['a', 'b', 'c', 'd']) await mkdir(join(root, name));
    const manifest = await observeArtifactManifest(root, undefined, undefined, 2);
    expect(manifest.files).toEqual([]);
    expect(manifest.limitations).toEqual([
      { path: 'c', kind: 'unsupported_entry', code: 'entry_limit' },
    ]);
  });

  it('records a terminal write that missed its walk as not observed', () => {
    const outputRoot = join(getArchonHome(), 'workspaces', 'owner', 'repo');
    const rooted = { id: 'run-1', output_root: outputRoot };
    const root = getRunArtifactsDirForRoot(outputRoot, 'run-1');
    const observed = { root, files: [], limitations: [] };
    expect(terminalArtifactsFor(rooted, observed)).toBe(observed);
    const notObserved = (root: string | null): ArtifactManifest => ({
      root,
      files: [],
      limitations: [{ path: '', kind: 'root_unavailable', code: 'not_observed' }],
    });
    expect(terminalArtifactsFor(rooted, undefined)).toEqual(notObserved(root));
    expect(terminalArtifactsFor(rooted, { ...observed, root: null })).toEqual(notObserved(root));
    expect(terminalArtifactsFor({ id: 'run-1', output_root: null }, observed)).toEqual(
      notObserved(null)
    );
  });
});

// Every run here has no storage root, so its observed manifest is fixed.
const unrooted = {
  root: null,
  files: [],
  limitations: [{ path: '', kind: 'root_unavailable' as const }],
};
function fold(
  input: Omit<Parameters<typeof buildTerminalRecord>[0], 'artifacts'>
): ReturnType<typeof buildTerminalRecord> {
  return buildTerminalRecord({ ...input, artifacts: unrooted });
}

describe('an unreadable node row in the terminal fold', () => {
  // Not JSON, and a record that fails its check: either says only the row's type, so whatever
  // that type, the node is a failure whose outcome is unknown, never completed or running.
  const unknown = {
    node_id: 'publish',
    state: 'failed',
    error:
      "the outcome of node 'publish' is unknown because its stored record could not be read. " +
      "Resuming runs node 'publish' again.",
    failure_kind: 'outcome_unknown',
  } as const;
  for (const eventType of ['node_started', 'node_completed', 'node_failed'])
    it.each([
      ['not JSON', '{"error":'],
      ['an invalid record', { node: { id: 'publish' }, error: 'boom' }],
    ])(`a ${eventType} row that is %s folds as an unknown outcome`, (_, data) => {
      const run = { id: 'run-1', metadata: {} };
      const events: TerminalRecordEvent[] = [
        { event_type: 'node_completed', step_name: 'publish', data: { node_output: 'ok' } },
        { event_type: eventType, step_name: 'publish', data },
      ];
      expect(buildRunNodeStates(run, events)).toEqual([unknown]);
    });

  it('a readable row after it supersedes it', () => {
    const events: TerminalRecordEvent[] = [
      { event_type: 'node_failed', step_name: 'publish', data: '{"error":' },
      { event_type: 'node_completed', step_name: 'publish', data: { node_output: 'ok' } },
    ];
    expect(buildRunNodeStates({ id: 'run-1', metadata: {} }, events)).toEqual([
      { node_id: 'publish', state: 'completed' },
    ]);
  });
});

describe('durable terminal projection', () => {
  it('preserves structured return values, failure cascades, and unstarted nodes without a report node', async () => {
    const record = fold({
      run: { ...run, metadata: { ...run.metadata, error: 'build failed' } },
      events: [
        node('node_completed', 'discover', {
          node_output: 'text wrapper',
          structured_output: { findings: ['one'] },
        }),
        node('node_failed', 'build', { error: 'compiler failed' }),
        node('node_skipped', 'report', {
          reason: 'trigger_rule',
          cause: { kind: 'upstream_failed', origin: 'build' },
        }),
      ],
    });
    expect(record.error).toBe('build failed');
    expect(record.first_failed_node).toBe('build');
    expect(record.outcome).toBeNull();
    expect(record.nodes).toEqual([
      { node_id: 'discover', state: 'completed' },
      { node_id: 'build', state: 'failed', error: 'compiler failed' },
      {
        node_id: 'report',
        state: 'skipped',
        reason: 'trigger_rule',
        cause: { kind: 'upstream_failed', origin: 'build' },
      },
      { node_id: 'untouched', state: 'pending' },
    ]);
    expect(record.returns).toEqual({
      availability: 'available',
      node_id: 'discover',
      value: { findings: ['one'] },
    });
    const events = [
      { event_type: 'workflow_failed', data: JSON.stringify({ terminal_record: record }) },
    ];
    expect(getTerminalRecord('failed', events)).toEqual(record);
    expect(getTerminalRecord('running', events)).toBeNull();
    expect(
      getTerminalRecord('failed', [...events, { event_type: 'workflow_failed', data: '{}' }])
    ).toBeNull();
  });

  it('selects the first surviving failure by event order rather than graph order', async () => {
    const record = fold({
      run,
      events: [
        node('node_failed', 'build', { error: 'earlier failure' }),
        node('node_failed', 'discover', { error: 'later failure' }),
      ],
    });
    expect(record.first_failed_node).toBe('build');
    expect(record.nodes.filter(node => node.state === 'failed').map(node => node.node_id)).toEqual([
      'discover',
      'build',
    ]);
  });

  it('replay replaces stale success/failure and cancellation truthfully retains running states', async () => {
    const record = fold({
      run: { ...run, status: 'cancelled' },
      events: [
        node('node_failed', 'build', { error: 'first attempt' }),
        node('node_started', 'build'),
        node('node_completed', 'build', { node_output: 'success' }),
        node('node_completed', 'discover', { node_output: 'old' }),
        node('node_started', 'discover'),
        node('node_suspended', 'discover', { suspend_point: 'wait' }),
      ],
    });
    expect(record.first_failed_node).toBeNull();
    expect(record.nodes[0]).toEqual({ node_id: 'discover', state: 'running' });
    expect(record.returns).toEqual({
      availability: 'unavailable',
      node_id: 'discover',
      reason: 'node_not_completed',
    });
  });

  it("carries a fan-out node's slot record through a replay, and drops it when the node restarts", () => {
    const fanOut = fanOutOutcome([
      { index: 0, outcome: 'completed', child_run_id: 'c0' },
      { index: 1, outcome: 'not_started', error: 'refused' },
    ]);
    const states = (events: TerminalRecordEvent[]) =>
      buildRunNodeStates(run, events).find(n => n.node_id === 'build');
    const completed = node('node_completed', 'build', {
      node_output: '[]',
      fan_out_outcome: fanOut,
    });
    expect(states([completed])).toEqual({
      node_id: 'build',
      state: 'completed',
      fan_out_outcome: fanOut,
    });
    expect(states([completed, node('node_skipped_prior_success', 'build')])).toEqual({
      node_id: 'build',
      state: 'completed',
      fan_out_outcome: fanOut,
    });
    expect(states([completed, node('node_started', 'build')])).toEqual({
      node_id: 'build',
      state: 'running',
    });
    expect(
      states([node('node_failed', 'build', { error: 'refused all', fan_out_outcome: fanOut })])
    ).toEqual({ node_id: 'build', state: 'failed', error: 'refused all', fan_out_outcome: fanOut });
  });

  it('keeps spilled outputs as explicit pointers and distinguishes absent from empty output', async () => {
    const record = fold({
      run,
      events: [
        node('node_completed', 'discover', {
          node_output: 'preview',
          node_output_truncated: true,
          node_output_spill_path: '/not/read',
          node_output_original_bytes: 999999,
        }),
      ],
    });
    expect(record.returns).toEqual({
      availability: 'truncated',
      node_id: 'discover',
      spill_path: '/not/read',
      original_bytes: 999999,
    });
    expect(fold({ run, events: [node('node_completed', 'discover')] }).returns).toMatchObject({
      reason: 'output_not_persisted',
    });
    expect(
      fold({
        run,
        events: [node('node_skipped_prior_success', 'discover', { node_output: '' })],
      }).returns
    ).toEqual({ availability: 'available', node_id: 'discover', value: '' });
    expect(fold({ run: { ...run, metadata: {} }, events: [] }).returns).toMatchObject({
      reason: 'graph_unavailable',
    });
  });

  it('surfaces malformed persisted records instead of treating corruption as history', () => {
    expect(() =>
      getTerminalRecord('failed', [
        { event_type: 'workflow_failed', data: { terminal_record: {} } },
      ])
    ).toThrow();
  });

  it('records why a run keeps the worktree it created, and nothing for one it did not', async () => {
    const owned_worktree = {
      envId: 'env-1',
      creationId: '00000000-0000-4000-8000-000000000001',
    };
    const disposition = async (
      status: 'completed' | 'failed' | 'cancelled',
      metadata: Record<string, unknown>
    ): Promise<unknown> =>
      fold({ run: { ...run, status, metadata }, events: [] }).worktree_disposition;

    expect(await disposition('failed', { owned_worktree })).toEqual({
      disposition: 'retained',
      reason: 'resumable',
    });
    expect(await disposition('cancelled', { owned_worktree })).toEqual({
      disposition: 'retained',
      reason: 'cancelled',
    });
    const assessed = { disposition: 'retained', reason: 'unpushed_commits', detail: '2' };
    expect(
      await disposition('completed', {
        owned_worktree,
        [WORKTREE_DISPOSITION_METADATA_KEY]: assessed,
      })
    ).toEqual(assessed);
    expect(await disposition('completed', { owned_worktree })).toBeUndefined();
    expect(
      await disposition('failed', {
        [WORKTREE_DISPOSITION_METADATA_KEY]: { disposition: 'release' },
      })
    ).toBeUndefined();
  });
});

describe('node outcomes observation', () => {
  it('reflects a resumed run: replayed nodes keep their output, a re-run failure clears', () => {
    const listing = buildNodeOutcomes(run, [
      node('node_completed', 'discover', { node_output: '{}', structured_output: { n: 1 } }),
      node('node_failed', 'build', { error: 'boom' }),
      // The resume replays `discover` from its prior success and re-runs `build`. The
      // replay's payload differs, so the entry must come from the replay record itself.
      node('node_skipped_prior_success', 'discover', { structured_output: { n: 2 } }),
      node('node_started', 'build'),
      node('node_completed', 'build', { node_output: 'ok' }),
    ]);
    expect(listing).toEqual({
      run_id: 'run-1',
      first_failed_node: null,
      nodes: [
        { node_id: 'discover', state: 'completed', output: { n: 2 } },
        { node_id: 'build', state: 'completed' },
        { node_id: 'report', state: 'pending' },
        { node_id: 'untouched', state: 'pending' },
      ],
    });
  });

  it.each([
    ['node_failed', { error: 'boom' }, 'failed'],
    ['node_started', {}, 'running'],
    ['node_always_run_reset', {}, 'pending'],
  ] as const)('never lists a completed output once the node is %s', (eventType, data, state) => {
    const listing = buildNodeOutcomes(run, [
      node('node_completed', 'discover', { node_output: '{}', structured_output: { n: 1 } }),
      node(eventType, 'discover', data),
    ]);
    expect(listing.nodes.find(entry => entry.node_id === 'discover')).toEqual({
      node_id: 'discover',
      state,
      ...(eventType === 'node_failed' ? { error: 'boom' } : {}),
    });
  });

  it('lists the reading invocation as running, and only that one', () => {
    const round = (iteration: number): Frame[] => [{ groupId: 'group', iteration }];
    const ownFailure = invocation('node_failed', 'group.check', round(2), { error: 'second' });
    const buildFailure = node('node_failed', 'build', { error: 'boom' });
    const events = [
      ownFailure,
      invocation('node_failed', 'group.check', round(1), { error: 'first' }),
      buildFailure,
    ];
    const reader = { path: 'group.check', loopPath: round(2) };
    const recorded = buildNodeOutcomes(run, events);
    const read = buildNodeOutcomes(run, events, reader);

    const isReader = (entry: NodeOutcome): boolean => entry.loop_group_path?.[0]?.iteration === 2;
    expect(recorded.nodes.find(isReader)).toMatchObject({ state: 'failed', error: 'second' });
    expect(read.nodes.find(isReader)).toEqual({
      node_id: 'group.check',
      state: 'running',
      loop_group_path: round(2),
    });
    const others = (listing: NodeOutcomesListing): NodeOutcome[] =>
      listing.nodes.filter(entry => !isReader(entry));
    expect(others(read)).toEqual(others(recorded));

    // The reader's own failure was the earliest; without it, another node's is.
    const failures = [ownFailure, buildFailure];
    expect(buildNodeOutcomes(run, failures).first_failed_node).toBe('group.check');
    expect(buildNodeOutcomes(run, failures, reader).first_failed_node).toBe('build');
  });
});

type Frame = { groupId: string; iteration: number };
/** A node record as the engine writes it inside a loop body: typed metadata with frames. */
function invocation(
  event_type: string,
  step_name: string,
  loopPath: Frame[],
  data: Record<string, unknown> = {},
  durationMs?: number
): TerminalRecordEvent {
  const id = `${step_name}-${JSON.stringify(loopPath)}`;
  const startedAt = '2026-11-16T10:00:00Z';
  return node(event_type, step_name, {
    node: { id: step_name.split('.').pop(), kind: 'exec', runtime: 'sh' },
    invocation: { id, startedAt, loopPath },
    attempt: { id: `${id}-attempt`, startedAt },
    binding: {},
    timing: { startedAt, ...(durationMs === undefined ? {} : { durationMs }) },
    spend: {
      tokens: { source: 'unavailable', reason: 'not_applicable' },
      costUsd: { source: 'unavailable', reason: 'not_applicable' },
      stopReason: { source: 'unavailable', reason: 'not_applicable' },
      numTurns: { source: 'unavailable', reason: 'not_applicable' },
    },
    accounting: 'node',
    ...data,
  });
}
function round(iteration: number, outcome: 'done' | 'fix running'): TerminalRecordEvent[] {
  const path = [{ groupId: 'group', iteration }];
  return [
    invocation('node_started', 'group.check', path),
    invocation('node_completed', 'group.check', path, { node_output: `check ${iteration}` }, 10),
    invocation('node_started', 'group.fix', path),
    ...(outcome === 'done'
      ? [invocation('node_completed', 'group.fix', path, { node_output: `fix ${iteration}` }, 20)]
      : []),
  ];
}
const loopRun = {
  ...run,
  metadata: { [RUN_GRAPH_METADATA_KEY]: { node_ids: ['group'], returns: 'group' } },
};

describe('loop rounds', () => {
  it("keeps a failed exec node's recorded stdout in its round", () => {
    const start = (iteration: number) =>
      startNodeExecution({
        runId: 'run-1',
        path: 'group.check',
        node: { id: 'check', kind: 'exec', runtime: 'sh', script: 'false' },
        invocation: newNodeInvocation([{ groupId: 'group', iteration }]),
      });
    const record = (iteration: number, failed: boolean): TerminalRecordEvent => {
      const { step_name, event_type, data } = serializeNodeStateRecord(
        finishNodeExecution(
          start(iteration),
          failed ? { status: 'failed', error: 'exit 1', exitCode: 1 } : { status: 'completed' },
          {
            durationMs: 5,
            output: failed
              ? { text: 'x', persisted: { text: 'lint: 3 errors', truncated: true } }
              : { text: 'clean' },
          }
        )
      );
      return { step_name, event_type, data };
    };
    const rounds = buildLoopRounds(loopRun, [record(1, true), record(2, false)]);
    expect(rounds.map(entry => entry.nodes[0])).toMatchObject([
      { state: 'failed', error: 'exit 1', output: 'lint: 3 errors', output_truncated: true },
      { state: 'completed', output: 'clean' },
    ]);
    expect(rounds[0]?.nodes[0]).not.toHaveProperty('structured_output');
  });

  it('reads each round with its own nodes, durations and outputs', () => {
    const rounds = buildLoopRounds(loopRun, [
      ...round(1, 'done'),
      ...round(2, 'done'),
      ...round(3, 'done'),
    ]);
    expect(rounds.map(entry => entry.loop_group_path)).toEqual([
      [{ groupId: 'group', iteration: 1 }],
      [{ groupId: 'group', iteration: 2 }],
      [{ groupId: 'group', iteration: 3 }],
    ]);
    expect(rounds[0]?.nodes).toEqual([
      {
        node_id: 'group.check',
        state: 'completed',
        started_at: '2026-11-16T10:00:00Z',
        duration_ms: 10,
        output: 'check 1',
      },
      {
        node_id: 'group.fix',
        state: 'completed',
        started_at: '2026-11-16T10:00:00Z',
        duration_ms: 20,
        output: 'fix 1',
      },
    ]);
    expect(rounds[2]?.nodes.map(entry => entry.output)).toEqual(['check 3', 'fix 3']);
  });

  it('shows a running loop as its finished rounds and the node the current round is in', () => {
    const rounds = buildLoopRounds(loopRun, [
      node('node_started', 'group'),
      ...round(1, 'done'),
      ...round(2, 'done'),
      ...round(3, 'fix running'),
    ]);
    expect(rounds).toHaveLength(3);
    expect(rounds[2]?.nodes.map(({ node_id, state }) => ({ node_id, state }))).toEqual([
      { node_id: 'group.check', state: 'completed' },
      { node_id: 'group.fix', state: 'running' },
    ]);
    expect(rounds[2]?.nodes[1]).not.toHaveProperty('output');
    expect(rounds[2]?.nodes[1]).not.toHaveProperty('duration_ms');
  });

  it('lists a nested loop round apart from the outer round that holds its group node', () => {
    const outer = [{ groupId: 'outer', iteration: 1 }];
    const inner = [...outer, { groupId: 'inner', iteration: 1 }];
    const rounds = buildLoopRounds(loopRun, [
      invocation('node_started', 'outer.inner', outer),
      invocation('node_completed', 'outer.inner.step', inner, { node_output: 'x' }, 5),
      invocation('node_completed', 'outer.inner', outer, {}, 7),
    ]);
    expect(rounds.map(entry => [entry.loop_group_path, entry.nodes.map(n => n.node_id)])).toEqual([
      [outer, ['outer.inner']],
      [inner, ['outer.inner.step']],
    ]);
  });

  it('times a retried node from its first attempt over every attempt', () => {
    const path = [{ groupId: 'group', iteration: 1 }];
    const attempt = (id: string, startedAt: string, durationMs?: number) => ({
      attempt: { id, startedAt },
      timing: { startedAt, ...(durationMs === undefined ? {} : { durationMs }) },
    });
    const first = attempt('a1', '2026-11-16T10:00:00Z', 25);
    const retry = attempt('a2', '2026-11-16T10:00:01Z', 4);
    const events = [
      invocation('node_started', 'group.check', path, attempt('a1', '2026-11-16T10:00:00Z')),
      invocation('node_failed', 'group.check', path, { ...first, error: 'capacity' }),
      invocation('node_started', 'group.check', path, attempt('a2', '2026-11-16T10:00:01Z')),
    ];
    expect(buildLoopRounds(loopRun, events)[0]?.nodes[0]).not.toHaveProperty('duration_ms');
    const done = invocation('node_completed', 'group.check', path, { ...retry, node_output: 'ok' });
    expect(buildLoopRounds(loopRun, [...events, done])[0]?.nodes[0]).toMatchObject({
      state: 'completed',
      started_at: '2026-11-16T10:00:00Z',
      duration_ms: 29,
    });
  });

  it('marks a round output the event log truncated', () => {
    const path = [{ groupId: 'group', iteration: 1 }];
    const [entry] =
      buildLoopRounds(loopRun, [
        invocation('node_completed', 'group.check', path, {
          node_output: 'preview',
          node_output_truncated: true,
        }),
      ])[0]?.nodes ?? [];
    expect(entry?.output_truncated).toBe(true);
  });

  it('is empty for a run that ran no loop', () => {
    expect(
      buildLoopRounds(run, [node('node_completed', 'discover', { node_output: 'ok' })])
    ).toEqual([]);
  });
});

describe('run steps', () => {
  const agent = { node: { id: 'build', kind: 'agent', source: { kind: 'inline' } } };

  it('lists the graph nodes in authored order with what each has recorded', () => {
    const { steps } = buildRunSteps(run, [
      invocation('node_started', 'build', [], { ...agent, model: 'sonnet' }),
      invocation('node_started', 'discover', []),
      invocation('node_completed', 'discover', [], {}, 1500),
      invocation('node_started', 'discover.inner', [{ groupId: 'discover', iteration: 1 }]),
    ]);
    expect(steps).toEqual([
      {
        node_id: 'discover',
        state: 'completed',
        command: true,
        started_at: '2026-11-16T10:00:00Z',
        duration_ms: 1500,
      },
      {
        node_id: 'build',
        state: 'running',
        model: 'sonnet',
        started_at: '2026-11-16T10:00:00Z',
      },
      { node_id: 'report', state: 'pending' },
      { node_id: 'untouched', state: 'pending' },
    ]);
  });

  it('times a retried step over every attempt, and not while the retry runs', () => {
    const attempt = (id: string, durationMs?: number) => ({
      attempt: { id, startedAt: '2026-11-16T10:00:00Z' },
      timing: {
        startedAt: '2026-11-16T10:00:00Z',
        ...(durationMs === undefined ? {} : { durationMs }),
      },
    });
    const events = [
      invocation('node_started', 'build', [], attempt('a1')),
      invocation('node_failed', 'build', [], { ...attempt('a1', 25), error: 'capacity' }),
      invocation('node_started', 'build', [], attempt('a2')),
    ];
    const build = (all: TerminalRecordEvent[]) =>
      buildRunSteps(run, all).steps.find(step => step.node_id === 'build');
    expect(build(events)).not.toHaveProperty('duration_ms');
    expect(
      build([...events, invocation('node_completed', 'build', [], attempt('a2', 4))])
    ).toMatchObject({ state: 'completed', duration_ms: 29 });
  });

  it('times a step a resume runs again from that invocation, not the failed one', () => {
    const second = {
      invocation: { id: 'resumed', startedAt: '2026-11-16T12:00:00Z', loopPath: [] },
      attempt: { id: 'resumed-attempt', startedAt: '2026-11-16T12:00:00Z' },
      timing: { startedAt: '2026-11-16T12:00:00Z' },
    };
    const { steps } = buildRunSteps(run, [
      invocation('node_failed', 'build', [], { error: 'boom' }, 40),
      invocation('node_started', 'build', [], second),
    ]);
    expect(steps.find(step => step.node_id === 'build')).toEqual({
      node_id: 'build',
      state: 'running',
      command: true,
      started_at: '2026-11-16T12:00:00Z',
    });
  });

  it('gives a step suspended at a gate no duration, since it has not ended', () => {
    const { steps } = buildRunSteps(run, [
      invocation('node_started', 'build', []),
      invocation('node_suspended', 'build', [], { suspend_point: 'approval' }, 17),
    ]);
    expect(steps.find(step => step.node_id === 'build')).toEqual({
      node_id: 'build',
      state: 'running',
      command: true,
      started_at: '2026-11-16T10:00:00Z',
    });
  });

  it('calls a run silent by design only while none of its running nodes records anything', () => {
    const kind = (id: string, node: Record<string, unknown>) => ({ node: { id, ...node } });
    const round = [{ groupId: 'build', iteration: 1 }];
    const group = invocation('node_started', 'build', [], kind('build', { kind: 'loop_group' }));
    const silent = (events: TerminalRecordEvent[]) => buildRunSteps(run, events).silent_by_design;

    expect(silent([])).toBe(false);
    expect(silent([invocation('node_started', 'discover', [])])).toBe(true);
    expect(silent([group, invocation('node_started', 'build.test', round)])).toBe(true);
    expect(
      silent([invocation('node_started', 'build', [], kind('build', { kind: 'workflow' }))])
    ).toBe(true);
    expect(
      silent([
        invocation('node_started', 'discover', []),
        invocation('node_completed', 'discover', []),
      ])
    ).toBe(false);
    expect(
      silent([
        group,
        invocation('node_started', 'build.review', round, {
          node: { id: 'review', kind: 'agent', source: { kind: 'inline' } },
        }),
      ])
    ).toBe(false);
    expect(
      silent([
        invocation('node_started', 'discover', []),
        invocation('node_started', 'build', [], agent),
      ])
    ).toBe(false);
  });

  it('marks a step whose latest execution is a command, and no other', () => {
    // `invocation` records an exec node unless told otherwise.
    const { steps } = buildRunSteps(run, [
      invocation('node_started', 'discover', []),
      invocation('node_completed', 'discover', []),
      invocation('node_started', 'build', [], agent),
      invocation('node_started', 'report', [], { node: { id: 'report', kind: 'workflow' } }),
    ]);
    expect(steps.map(({ node_id, command }) => ({ node_id, command }))).toEqual([
      { node_id: 'discover', command: true },
      { node_id: 'build', command: undefined },
      { node_id: 'report', command: undefined },
      { node_id: 'untouched', command: undefined },
    ]);
  });

  it('drops the timing of a step reset for a re-run', () => {
    const { steps } = buildRunSteps(run, [
      invocation('node_completed', 'build', [], {}, 40),
      node('node_always_run_reset', 'build'),
    ]);
    expect(steps.find(step => step.node_id === 'build')).toEqual({
      node_id: 'build',
      state: 'pending',
    });
  });

  it('lists every recorded node, in first-appearance order, when the run recorded no graph', () => {
    const { steps } = buildRunSteps({ id: 'run-1', metadata: {} }, [
      node('node_started', 'second'),
      node('node_completed', 'first'),
      node('node_completed', 'second'),
    ]);
    expect(steps).toEqual([
      { node_id: 'second', state: 'completed' },
      { node_id: 'first', state: 'completed' },
    ]);
  });
});

describe('why a run that ended needs a look', () => {
  const record = (
    fields: Partial<Parameters<typeof terminalReason>[0] & object>
  ): Parameters<typeof terminalReason>[0] => ({
    run_id: 'run-1',
    status: 'completed',
    outcome: null,
    error: null,
    first_failed_node: null,
    nodes: [],
    returns: { availability: 'unavailable', node_id: null, reason: 'not_declared' },
    artifacts: { root: null, files: [], limitations: [] } as unknown as ArtifactManifest,
    ...fields,
  });
  const returned = (value: unknown) =>
    record({
      outcome: 'failed',
      returns: { availability: 'available', node_id: 'verdict', value },
    });

  it('a failed outcome gives what its returns node said, as a bounded excerpt', () => {
    expect(
      terminalReason(
        returned({
          green: false,
          summary: '\nmain is red: lint fails on dev since 4b58832.\nSecond line, not shown.',
          next: 'x'.repeat(400),
          detail: 'a third text field, past the two-line bound',
        })
      )
    ).toEqual([
      'summary: main is red: lint fails on dev since 4b58832.',
      `next: ${'x'.repeat(193)}…`,
    ]);
    expect(terminalReason(returned('\nItem 12 is stuck.\n\nIt waits on a review.\nMore.'))).toEqual(
      ['Item 12 is stuck.', 'It waits on a review.']
    );
    expect(terminalReason(returned({ green: false }))).toEqual([]);
    expect(
      terminalReason(returned({ 'why\n it\r\nfailed': 'lint', 'build  step': 'tsc' }))
    ).toEqual(['why it failed: lint', 'build  step: tsc']);
  });

  it("a failed run gives its first failed node's error, or else the run's own", () => {
    const failed = record({
      status: 'failed',
      error: 'run stopped',
      first_failed_node: 'build',
      nodes: [
        { node_id: 'build', state: 'failed', error: 'exit 2: tsc failed\nstack…\nrun bun install' },
      ],
    });
    expect(terminalReason(failed)).toEqual(['exit 2: tsc failed stack… run bun install']);
    expect(terminalReason({ ...failed!, nodes: [] })).toEqual(['run stopped']);
    // The node's recorded kind leads its reason: the name a retry policy targets.
    const kinded = {
      ...failed!,
      nodes: [{ ...failed!.nodes[0]!, failure_kind: 'schema_unmet' as const }],
    };
    expect(terminalReason(kinded)).toEqual([
      '(schema_unmet) exit 2: tsc failed stack… run bun install',
    ]);
  });

  it('a long error keeps its start and its end, and says how to read what is left out', () => {
    const failedWith = (error: string) => terminalReason(record({ status: 'failed', error }));
    const atLimit = `${'s'.repeat(300)}${'e'.repeat(300)}`;
    expect(failedWith(atLimit)).toEqual([atLimit]);
    const long = `${'s'.repeat(200)}${'m'.repeat(733)}${'e'.repeat(400)}`;
    expect(failedWith(long)).toEqual([
      `${'s'.repeat(200)} …[733 characters left out; all of it: archon workflow get run-1]… ${'e'.repeat(400)}`,
    ]);
    expect(failedWith(' \n ')).toEqual([]);
  });

  it('a run that needs no look, and a run with no record, give none', () => {
    expect(terminalReason(record({}))).toEqual([]);
    expect(
      terminalReason(
        record({
          outcome: 'succeeded',
          returns: { availability: 'available', node_id: 'verdict', value: 'All good.' },
        })
      )
    ).toEqual([]);
    expect(terminalReason(null)).toEqual([]);
  });
});

describe('a scheduled retry', () => {
  const retry = (step: string) =>
    // A field this build does not know, as a newer writer may add: the row still reads.
    node('node_retry_scheduled', step, {
      nodeId: step,
      retry_class: 'transient',
      retry_attempt: 1,
      written_by_newer_archon: { reason: 'x' },
    });
  const attempt = (step: string, loopPath: Frame[] = []) => [
    invocation('node_started', step, loopPath),
    invocation('node_failed', step, loopPath, { error: 'reset', failure_kind: 'transient' }),
  ];

  it('leaves a node whose attempt failed running, and a failed last attempt failed', () => {
    const between = [...attempt('build'), retry('build')];
    expect(buildRunNodeStates(run, between).find(n => n.node_id === 'build')).toEqual({
      node_id: 'build',
      state: 'running',
    });
    expect(fold({ run, events: between }).first_failed_node).toBeNull();

    const exhausted = [...between, ...attempt('build')];
    expect(buildRunNodeStates(run, exhausted).find(n => n.node_id === 'build')).toEqual({
      node_id: 'build',
      state: 'failed',
      error: 'reset',
      failure_kind: 'transient',
    });
    expect(fold({ run, events: exhausted }).first_failed_node).toBe('build');
  });

  // A row that cannot be read names no invocation: it is the latest record of the one before
  // it, never a new root invocation, so a readable completion of that round supersedes it.
  it("folds a loop body node's unreadable row onto its invocation", () => {
    const path = [{ groupId: 'group', iteration: 1 }];
    const started = invocation('node_started', 'group.check', path);
    const damaged = { event_type: 'node_completed', step_name: 'group.check', data: '{' };
    expect(buildLoopRounds(loopRun, [started, damaged])[0]?.nodes[0]).toMatchObject({
      node_id: 'group.check',
      state: 'failed',
      failure_kind: 'outcome_unknown',
    });
    expect(buildNodeOutcomes(loopRun, [started, damaged]).nodes).toEqual([
      { node_id: 'group', state: 'pending' },
      expect.objectContaining({ node_id: 'group.check', loop_group_path: path }),
    ]);
    const completed = [started, damaged, invocation('node_completed', 'group.check', path)];
    expect(buildLoopRounds(loopRun, completed)[0]?.nodes[0]).toMatchObject({
      node_id: 'group.check',
      state: 'completed',
    });
    expect(buildNodeOutcomes(loopRun, completed)).toMatchObject({
      nodes: [
        { node_id: 'group', state: 'pending' },
        { node_id: 'group.check', state: 'completed', loop_group_path: path },
      ],
      first_failed_node: null,
    });
  });

  it("folds a loop body node's retry onto the invocation that failed", () => {
    const path = [{ groupId: 'group', iteration: 1 }];
    const events = [...attempt('group.check', path), retry('group.check')];
    expect(buildLoopRounds(loopRun, events)[0]?.nodes[0]).toMatchObject({
      node_id: 'group.check',
      state: 'running',
    });
    expect(buildNodeOutcomes(loopRun, events).nodes).toEqual([
      { node_id: 'group', state: 'pending' },
      { node_id: 'group.check', state: 'running', loop_group_path: path },
    ]);
  });
});
