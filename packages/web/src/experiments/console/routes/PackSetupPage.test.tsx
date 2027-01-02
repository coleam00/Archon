import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import {
  bindingState,
  EventRows,
  PackSetupPage,
  providerState,
  watcherLine,
} from './PackSetupPage';
import { smallGraph } from '../factory/__fixtures__/small-pack';
import { stageModels } from './pack-setup-roles';
import type { EventList, PackGraph } from '../skills/items';

type Arrow = PackGraph['arrows'][number];
const declared = (binding: string) => ({ binding, problems: [] });
const file = (name: string, problems: string[] = []) => ({
  file: `/home/triggers/${name}.json`,
  sourceInstanceId: name,
  problems,
});
const arrow = (from: string, to: string, rest: Pick<Arrow, 'active' | 'declared' | 'installed'>) =>
  ({ from: { stage: from, outcome: 'done' }, to, linked: null, ...rest }) as Arrow;

test('setup tells registered bindings from missing and left-over ones, and reports their problems', () => {
  const state = bindingState({
    arrows: [
      arrow('plan', 'build', {
        active: true,
        declared: declared('build'),
        installed: file('build'),
      }),
      arrow('build', 'check', { active: false, declared: declared('check'), installed: null }),
      arrow('plan', 'old', {
        active: true,
        declared: null,
        installed: file('old', ["workflow 'old' was not found"]),
      }),
    ],
  });
  expect([state.declared, state.registered]).toEqual([2, 1]);
  expect(state.missing.map(missing => missing.to)).toEqual(['check']);
  expect(state.leftOver.map(left => left.to)).toEqual(['old']);
  expect(state.problems.map(({ arrow: at, problem }) => [at.to, problem])).toEqual([
    ['old', "workflow 'old' was not found"],
  ]);
});

test('a provider is configured only when the default is one of the registered providers', () => {
  expect(providerState('claude', ['claude', 'codex']).ok).toBe(true);
  expect(providerState(undefined, ['claude']).ok).toBe(false);
  expect(providerState('pi', ['claude']).ok).toBe(false);
});

test('the watcher line says never, unreadable, a clean pass, a failed pass and an earlier failure apart', () => {
  const now = Date.parse('2026-11-24T12:00:40Z');
  const at = '2026-11-24T12:00:00Z';
  const pass = { at, pid: 1, ok: true, parts: {} };
  type LastPass = Parameters<typeof watcherLine>[0]['lastPass'];
  const read = (lastPass: LastPass, lastPassUnreadable: string | null = null) =>
    watcherLine({ lastPass, lastPassUnreadable }, now);
  const lines = [
    read(null),
    read(null, 'ok: expected boolean'),
    read(pass),
    read({ ...pass, ok: false, parts: { observe: { at, ok: false, errors: ['rate limited'] } } }),
    read({ ...pass, lastFailure: { at, errors: ['unknown user'] } }),
  ];
  expect(new Set(lines).size).toBe(5);
  expect(lines[1]).toContain('ok: expected boolean');
  expect(lines[3]).toContain('rate limited');
  expect(lines[4]).toContain('unknown user');
});

// A watcher that died is not a failed pass: the line says it beside the pass it last recorded.
test('the watcher line names the last watcher exit with its code and reason', () => {
  const now = Date.parse('2026-11-24T12:00:40Z');
  const at = '2026-11-24T12:00:00Z';
  const line = watcherLine(
    {
      lastPass: {
        at,
        pid: 1,
        ok: true,
        parts: {},
        lastExit: { at, pid: 42, code: 1, reason: 'database is locked' },
      },
      lastPassUnreadable: null,
    },
    now
  );
  expect(line).toStartWith('The wake watcher last read');
  expect(line).toContain('A watcher (pid 42) exited with code 1');
  expect(line).toContain('database is locked');
});

// A gap in which the watcher could not write its record is said beside the pass it recorded.
test('the watcher line names a record the watcher could not write, with its path and error', () => {
  const now = Date.parse('2026-12-08T17:00:00Z');
  const path = '/home/.archon/schedules/job.last-pass.json';
  const line = watcherLine(
    {
      lastPass: {
        at: '2026-12-08T16:59:55Z',
        pid: 1,
        ok: true,
        parts: {},
        lastRecordFailure: {
          since: '2026-12-08T12:20:00Z',
          at: '2026-12-08T16:59:50Z',
          path,
          error: "ENOENT: no such file or directory, open '/home/.archon/schedules/x.tmp'",
        },
      },
      lastPassUnreadable: null,
    },
    now
  );
  expect(line).toStartWith('The wake watcher last read');
  expect(line).toContain(path);
  expect(line).toContain('ENOENT');
});

test('event bindings show their labels, and one that does not load is never read as none registered', () => {
  const binding = {
    ...{ sourceInstanceId: 'github', bindingId: 'intake', file: '/e/intake.json' },
    ...{ described: true, event: 'label.changed', repo: null, workflow: 'plan', cwd: '/srv/web' },
    labels: [
      { label: 'factory', labellers: ['octo'] },
      { label: 'closed', labellers: [] },
    ],
    ...{ settings: {}, pack: null, observed: true, everySeconds: 60, delivered: false, keptBy: [] },
    ...{ addressTakes: null, addressNote: null },
    ...{ reason: null, lastRead: null, lastFailure: null, fault: null },
  };
  const project = { id: 'p', name: 'web' };
  const html = (read: Partial<EventList>): string =>
    renderToStaticMarkup(<EventRows projects={[]} faults={[]} oldSources={[]} {...read} />);

  const listed = html({
    projects: [{ project, events: [binding], clocks: [], attention: [], fires: [] }],
  });
  expect(listed).toContain('label factory, added by octo');
  expect(listed).toContain('label closed, added by nobody');
  expect(html({})).toContain('None is registered');

  const fault = { file: binding.file, reason: 'selector: is wrong', fix: 'fix the file' };
  const kept = 'it does not load, but the version loaded before still runs in archon serve';
  const unloaded = { described: false, cwd: null, workflow: null, observed: null, delivered: null };
  const broken = html({
    projects: [
      {
        project: null,
        events: [{ ...binding, ...unloaded, labels: [], reason: kept, fault }],
        clocks: [],
        attention: [],
        fires: [],
      },
    ],
    faults: [fault, { file: '/e/github.json', reason: 'not JSON', fix: 'fix the source' }],
  });
  expect(broken).toContain(kept);
  expect(broken).toContain('not JSON. Fix: fix the source');
  expect(broken.split(fault.reason)).toHaveLength(2);
  expect(broken).not.toContain('None is registered');
});

test('two rules that run a role on different models are told apart, and a shared answer once', () => {
  const rule = (name: string, model: string): PackGraph['rules'][number] => ({
    rule: name,
    file: `/t/${name}.json`,
    starts: 'acme/flow:build',
    configSource: `/c/${name}.yaml`,
    runAsUserId: 'u1',
    roles: [
      {
        names: ['@builder'],
        fallback: 'large',
        resolution: { provider: 'claude', model, uses: '@builder', setBy: 'run' },
      },
      {
        names: ['@judge'],
        fallback: 'small',
        resolution: { provider: 'claude', model: 'tiny', uses: 'small', setBy: 'built-in' },
      },
    ],
    problems: [],
  });
  const answers = stageModels({
    stages: [{ ...smallGraph.stages[0]!, name: 'acme/flow:build', workflow: 'build' }],
    rules: [rule('one', 'model-one'), rule('two', 'model-two')],
  })[0]?.answers;

  expect(answers?.map(answer => answer.rules)).toEqual([['one'], [], ['two']]);
  expect(answers?.[0]?.text).toContain('model-one');
  expect(answers?.[0]?.text).toContain('/c/one.yaml');
  expect(answers?.[2]?.text).toContain('model-two');
});

test('the header links back to the board of the project, not of the pack', () => {
  const html = renderToStaticMarkup(
    <MemoryRouter initialEntries={['/console/p/project-1/packs/sdlc/setup']}>
      <Routes>
        <Route path="/console/p/:projectId/packs/:pack/setup" element={<PackSetupPage />} />
      </Routes>
    </MemoryRouter>
  );
  expect(html).toContain('href="/console/p/project-1/board"');
});
