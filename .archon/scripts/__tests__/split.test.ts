import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { trackTempRoots } from './temp-roots';
import { filedIssues, type SplitIssue, type SplitRecord, splitMarker } from '../../workflows/sdlc/.shared/split';
import { state } from 'archon:script';
import { newWorkItem, parseWorkItem, type TriageFacts, type WorkItem } from '../../workflows/sdlc/.shared/workitem';
import { gitCheckout, hostCli, labelWrites, packScriptRunner, PR, type ScriptRun, type TrackerIssue } from './deliver-checks-harness';

const { runPackScript } = packScriptRunner();
const track = trackTempRoots();

const FAKE_ARCHON = resolve(import.meta.dir, 'fixtures/fake-archon-runs.ts');
const SUBJECT = { repo: PR.repo, number: 7 };
const AT = '2026-10-30T00:00:00.000Z';

const TRIAGE: TriageFacts = {
  verdict: { contract: 'READY', route: 'split' },
  pull_request: null,
  type: { value: 'feature', reason: 'r' },
  size: { value: 'l', reason: 'r' },
  complexity: { value: 'medium', reason: 'r' },
  importance: { value: 'high', reason: 'r' },
  urgency: { value: 'none', reason: 'r' },
  at: AT,
  run_id: 'intake-run',
};

const ISSUES = [
  { key: 'measure', title: 'Measure the signal', body: 'The measurement contract.' },
  { key: 'feature', title: 'Ship the thin slice', body: 'The slice contract.' },
];
const COMMENT = 'A PRD, split by phase.\n\nLater: widen to every route, once the slice moves the median.';

interface Install {
  readonly checkout: string;
  readonly env: Record<string, string>;
}

function install(): Install {
  const checkout = gitCheckout(track);
  const home = track(mkdtempSync(join(tmpdir(), 'archon-split-home-')));
  return {
    checkout,
    env: {
      ARCHON_HOME: home,
      HOME: home,
      DATABASE_URL: '',
      ARCHON_TELEMETRY_DISABLED: '1',
      INTAKE_STATE_CWD: checkout,
      INTAKE_HOST_CLI: JSON.stringify(hostCli()),
    },
  };
}

function inProcess<T>(at: Install, body: () => T): T {
  const saved = { ...process.env };
  Object.assign(process.env, at.env, { ARCHON_CLI_COMMAND: JSON.stringify([process.execPath, FAKE_ARCHON]) });
  try {
    return body();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/**
 * Store the item as a split queue run holding its claim finds it. Each test installs a
 * fresh store and seeds it once, so this is one create: every state call starts the CLI.
 */
function seed(at: Install, change: (doc: WorkItem) => WorkItem = doc => doc): void {
  const fresh = newWorkItem(SUBJECT, AT);
  const doc = change({
    ...fresh,
    stage: 'split',
    trust: 'maintainer',
    claim: { run_id: 'run-1', at: AT, requests: [] },
    facts: { ...fresh.facts, triage: TRIAGE },
  });
  inProcess(at, () => expect(state.put('work/7', doc, { ifRevision: 0 }).ok).toBe(true));
}

/** The issues an earlier split run filed from ISSUES. */
const FILED: readonly SplitIssue[] = [
  { key: 'measure', number: 100, url: 'https://github.com/o/r/issues/100', title: 'Measure the signal' },
  { key: 'feature', number: 101, url: 'https://github.com/o/r/issues/101', title: 'Ship the thin slice' },
];
const SPLIT_DONE: SplitRecord = { status: 'done', kind: 'prd', issues: FILED, adopted: [], at: AT, run_id: 'run-0' };

/** The item as an earlier split left it, sent back to split by a re-triage. */
function splitBefore(doc: WorkItem): WorkItem {
  return { ...doc, facts: { ...doc.facts, split: SPLIT_DONE } };
}

function stored(at: Install): WorkItem {
  return inProcess(at, () => parseWorkItem(state.get('work/7').value));
}

function publish(
  at: Install,
  split: unknown,
  { issues = [], existing = [], planned = ISSUES }: { issues?: TrackerIssue[]; existing?: unknown[]; planned?: unknown[] } = {}
): ScriptRun {
  return runPackScript('split/scripts/publish', {
    cwd: at.checkout,
    forge: { kind: 'command', argv: [process.execPath, FAKE_ARCHON], fakeForge: true },
    tracker: { issue: { number: 7, author: 'Maintainer', body: 'The PRD.' }, issueLabels: ['archon-split'], issues },
    inputs: {
      ...at.env,
      WORKFLOW_ID: 'run-1',
      INPUTS_PATH: 'slice',
      INPUTS_ITEM: JSON.stringify(SUBJECT),
      INPUTS_SPLIT: JSON.stringify(split),
      INPUTS_ISSUES: JSON.stringify(planned),
      INPUTS_EXISTING: JSON.stringify(existing),
      INPUTS_COMMENT: COMMENT,
      INPUTS_SUMMARY: 'Measure first.',
    },
  });
}

function ok(result: ScriptRun): Record<string, unknown> {
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: '' });
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('split publish', () => {
  test("files the current phase once and posts the agent's comment as written", () => {
    const at = install();
    seed(at);
    const run = publish(at, { kind: 'prd' });
    expect(ok(run)).toMatchObject({ path: 'slice', item: 7, kind: 'prd' });
    expect(run.createdIssues.map(issue => [issue.number, issue.title])).toEqual([
      [100, 'Measure the signal'],
      [101, 'Ship the thin slice'],
    ]);
    expect(run.createdIssues[0]?.body).toBe(`${splitMarker(7, 'measure')}\n\nThe measurement contract.`);
    // The agent's text is posted unchanged; the script adds only the marker and the filed issues.
    expect(run.comments).toEqual([
      { issue: 7, body: `<!-- archon-split -->\n\n${COMMENT}\n\n- #100 Measure the signal\n- #101 Ship the thin slice` },
    ]);
    expect(labelWrites(run, 7).add).toContain('archon-prd');
    expect(run.closes).toEqual([]);
  });

  test('a rerun files none of the issues the item records', () => {
    const at = install();
    seed(at, splitBefore);
    // The tracker is empty on purpose: holding the issues would let marker recovery
    // stand in for the record, and a rerun that ignored it would still file nothing.
    const run = publish(at, { kind: 'prd' });
    ok(run);
    expect(run.createdIssues).toEqual([]);
    expect(run.comments).toEqual([
      { issue: 7, body: `<!-- archon-split -->\n\n${COMMENT}\n\n- #100 Measure the signal\n- #101 Ship the thin slice` },
    ]);
  });

  test('an issue filed before a stop, but not recorded, is recovered by its marker', () => {
    const at = install();
    seed(at);
    const filed: TrackerIssue = { number: 100, title: 'Measure the signal', body: `${splitMarker(7, 'measure')}\n\nThe measurement contract.`, state: 'OPEN' };
    // The agent also lists the unrecorded issue as an existing one; it shows only as filed.
    const run = publish(at, { kind: 'bundle' }, { issues: [filed], existing: [{ number: 100, why: 'owns the measurement' }] });
    expect(ok(run)).toMatchObject({ adopted: [] });
    expect(run.createdIssues.map(issue => issue.title)).toEqual(['Ship the thin slice']);
    // A bundle is closed with its list; it gets no PRD label.
    expect(run.closes).toEqual([{ number: 7, state: 'closed', state_reason: 'completed' }]);
    expect(labelWrites(run, 7).add).not.toContain('archon-prd');
    expect(filedIssues(stored(at).facts.split).map(issue => issue.number)).toEqual([100, 101]);
  });

  test('an epic stays open', () => {
    const at = install();
    seed(at);
    const run = publish(at, { kind: 'epic' });
    ok(run);
    expect(run.closes).toEqual([]);
    expect(labelWrites(run, 7).add).not.toContain('archon-prd');
  });

  test('an open existing issue is adopted and never filed; a closed one files nothing', () => {
    const at = install();
    seed(at);
    const owner: TrackerIssue = { number: 50, title: 'The light route', body: 'Owned elsewhere.', state: 'OPEN' };
    const run = publish(at, { kind: 'prd' }, { issues: [owner], existing: [{ number: 50, why: 'it owns the light route' }], planned: [] });
    expect(ok(run)).toMatchObject({ adopted: [{ number: 50, why: 'it owns the light route' }] });
    expect(run.createdIssues).toEqual([]);

    const other = install();
    seed(other);
    const closed = publish(other, { kind: 'prd' }, { issues: [{ ...owner, state: 'CLOSED' }], existing: [{ number: 50, why: 'w' }] });
    expect(closed.code).not.toBe(0);
    expect(closed.stderr).toContain('existing issue 50 is closed, not open');
    expect(closed.createdIssues).toEqual([]);
  });

  test('an item judged one work item files nothing and moves to its build route', () => {
    const at = install();
    seed(at);
    const run = publish(at, { kind: 'whole', route: 'plan' }, { planned: [] });
    expect(ok(run)).toMatchObject({ kind: 'whole', issues: [] });
    expect(run.createdIssues).toEqual([]);
    expect(run.comments).toEqual([{ issue: 7, body: `<!-- archon-split -->\n\n${COMMENT}` }]);
    expect(labelWrites(run, 7)).toEqual({ add: ['archon-plan'], remove: ['archon-split'] });
    expect(stored(at)).toMatchObject({ stage: 'plan', claim: null, facts: { split: { status: 'whole', route: 'plan' } } });
  });

  test('an item an earlier split filed issues from cannot be built whole', () => {
    const at = install();
    seed(at, splitBefore);
    const run = publish(at, { kind: 'whole', route: 'plan' }, { planned: [] });
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain('the item is already split into #100, #101, so it cannot be built whole');
    expect(run.comments).toEqual([]);
    expect(stored(at).stage).toBe('split');
  });
});
