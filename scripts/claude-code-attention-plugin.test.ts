import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, test } from 'bun:test';
import {
  attentionQueueItemSchema,
  type AttentionQueueItem as EngineAttentionQueueItem,
} from '../packages/workflows/src/attention-queue.ts';
import {
  attentionStreamLineSchema,
  type AttentionStreamLine as EngineAttentionStreamLine,
} from '../packages/workflows/src/attention-watch.ts';
import {
  buildAnswerArgv,
  buildSnapshotArgv,
  buildWatchArgv,
  fetchAttentionSnapshot,
  parseAnswerResult,
  submitAttentionAnswer,
} from '../plugins/claude-code-attention/hooks/archon-cli.ts';
import {
  type AttentionQueueItem,
  type AttentionStreamLine,
  applySnapshot,
  applySnapshotIfCurrent,
  applyStreamLine,
  beginWatchConnection,
  createQueueState,
  declaredChoicesForItem,
  endWatchConnection,
  findItemByRefOrRunId,
  getSortedOpenItems,
  nextBackoffMs,
  parseSnapshotJson,
  parseStreamLine,
  replayBufferedStreamLines,
  splitJsonLines,
  validateAnswerChoice,
  validateAnswerSubmission,
} from '../plugins/claude-code-attention/hooks/queue-state.ts';
import {
  type ModApi,
  type ModHookRegistrar,
  type ModProcessChunk,
  type ModProcessSpawnResult,
  type ModProcessStream,
  type ModToolCallEvent,
  type ModUiRenderEvent,
  classifyProcessChunk,
  register,
} from '../plugins/claude-code-attention/hooks/register.ts';
import type {
  HookStream as ModsHookStream,
  ProcessSpawnChunk as ModsProcessSpawnChunk,
  ProcessSpawnResult as ModsProcessSpawnResult,
} from './fixtures/claude-code-mods';

const PLUGIN_ROOT = join(import.meta.dir, '..', 'plugins', 'claude-code-attention');

type AssertAssignable<From, To> = [From] extends [To] ? true : false;
type AssertMutuallyAssignable<A, B> =
  AssertAssignable<A, B> extends true ? AssertAssignable<B, A> : false;

const PAUSED_RUN_ITEM = {
  kind: 'attention',
  ref: 'run-123:occ-1',
  project: { key: 'owner/repo', codebaseId: 'cb-1', name: 'Archon' },
  item: { id: 'item-1', projectKey: 'owner/repo', key: '#4349', title: 'Claude Code plugin' },
  priority: true,
  revision: 1,
  labels: { stage: 'review' },
  pausedAt: '2026-11-28T10:00:00.000Z',
  run: {
    id: 'run-123',
    workflow: 'archon-review',
    parentRunId: null,
    fanOut: null,
    node: 'decide',
    occurrence: 'occ-1',
    context: {
      artifactsDir: '/tmp/artifacts/run-123',
      transcript: '/tmp/transcripts/run-123.jsonl',
      workingPath: '/tmp/wt/run-123',
      branch: 'feat/test',
    },
  },
  message: 'Proceed with merge after fixing lint?',
  form: 'select',
  options: [
    { id: 'merge', label: 'Merge', does: 'Merge PR now' },
    { id: 'revise', label: 'Revise', does: 'Open another rework round' },
  ],
  other: true,
  recommendation: { option: 'merge', why: 'All checks passed', confidence: 'high' },
  context: 'Blocks delivery until decided.',
} satisfies AttentionQueueItem & EngineAttentionQueueItem;

const ASK_ITEM = {
  kind: 'attention',
  ref: 'ask:ask-99',
  project: { key: 'owner/repo', codebaseId: 'cb-1', name: 'Archon' },
  item: { id: 'item-2', projectKey: 'owner/repo', key: '#5441' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: '2026-11-28T09:00:00.000Z',
  askedIn: { runId: 'run-999', workflow: 'archon-plan' },
  message: 'Choose target rollout phase',
  form: 'select',
  options: [
    { id: 'now', does: 'Start immediately', cost: 'low' },
    { id: 'later', does: 'Defer to next cycle' },
  ],
  other: true,
  noRecommendation: 'Product trade-off requires human choice.',
  artifacts: [{ type: 'archon_artifact', run_id: 'run-999', path: 'plan.md' }],
} satisfies AttentionQueueItem & EngineAttentionQueueItem;

const MULTI_SELECT_ITEM = {
  kind: 'attention',
  ref: 'run-multi:occ-m1',
  project: { key: 'owner/repo', codebaseId: 'cb-1', name: 'Archon' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: '2026-11-28T09:30:00.000Z',
  run: {
    id: 'run-multi',
    workflow: 'archon-checks',
    parentRunId: null,
    fanOut: null,
    node: 'select-checks',
    occurrence: 'occ-m1',
    context: {
      artifactsDir: null,
      transcript: null,
      workingPath: null,
      branch: null,
    },
  },
  message: 'Select checks to re-run',
  form: 'multi_select',
  options: [
    { id: 'lint', label: 'Lint' },
    { id: 'test', label: 'Test' },
    { id: 'build', label: 'Build' },
  ],
} satisfies AttentionQueueItem & EngineAttentionQueueItem;

const MESSAGE_ITEM = {
  kind: 'attention',
  ref: 'run-msg:occ-msg1',
  project: { key: 'owner/repo', codebaseId: 'cb-1', name: 'Archon' },
  priority: false,
  revision: 1,
  labels: {},
  pausedAt: '2026-11-28T09:45:00.000Z',
  run: {
    id: 'run-msg',
    workflow: 'archon-note',
    parentRunId: null,
    fanOut: null,
    node: 'ask-note',
    occurrence: 'occ-msg1',
    context: {
      artifactsDir: null,
      transcript: null,
      workingPath: null,
      branch: null,
    },
  },
  message: 'Provide release notes summary',
  form: 'message',
  options: [],
} satisfies AttentionQueueItem & EngineAttentionQueueItem;

// Compile-time & runtime conformance between plugin DTOs and @archon/workflows schemas.
function _checkItemConformance(item: EngineAttentionQueueItem): AttentionQueueItem {
  return item;
}
void _checkItemConformance;

/**
 * The subset of the watch protocol the plugin consumes. Assigning an engine line to this
 * projection (no cast) makes a drifted shared field fail to compile; the `terminal` case
 * carries the engine's `reason: string[]`, so a plugin that only accepts `string` is rejected.
 */
function projectStreamLine(line: EngineAttentionStreamLine): AttentionStreamLine {
  switch (line.type) {
    case 'attention':
      return { type: 'attention', cursor: line.cursor, snapshot: line.snapshot, item: line.item };
    case 'resolved':
    case 'unmatched':
      return { type: line.type, cursor: line.cursor, ref: line.ref };
    case 'terminal':
      return { type: 'terminal', cursor: line.cursor, reason: line.reason };
    case 'degraded':
      return { type: 'degraded', cursor: line.cursor, reason: line.reason };
    case 'error':
      return { type: 'error', error: line.error };
    default:
      return { type: line.type, cursor: line.cursor };
  }
}
void projectStreamLine;

describe('claude-code-attention conformance with @archon/workflows', () => {
  test('copied Claude Code mod process types match the pinned declaration fixture', () => {
    // Compile-time only: a local declaration that stops matching
    // scripts/fixtures/claude-code-mods.d.ts fails `tsc -b scripts/tsconfig.json`.
    const conformance: [
      AssertMutuallyAssignable<ModProcessChunk, ModsProcessSpawnChunk>,
      AssertMutuallyAssignable<ModProcessSpawnResult, ModsProcessSpawnResult>,
      AssertAssignable<
        ModsHookStream<ModsProcessSpawnChunk | string, ModsProcessSpawnResult>,
        ModProcessStream
      >,
    ] = [true, true, true];
    expect(conformance).toEqual([true, true, true]);
  });

  test('sample queue items and watch lines conform to engine Zod schemas', () => {
    expect(attentionQueueItemSchema.parse(PAUSED_RUN_ITEM)).toBeDefined();
    expect(attentionQueueItemSchema.parse(ASK_ITEM)).toBeDefined();
    expect(attentionQueueItemSchema.parse(MULTI_SELECT_ITEM)).toBeDefined();
    expect(attentionQueueItemSchema.parse(MESSAGE_ITEM)).toBeDefined();

    const readyLine = { type: 'ready', cursor: 'sql:1' };
    const attnLine = {
      type: 'attention',
      cursor: 'sql:2',
      snapshot: true,
      project: PAUSED_RUN_ITEM.project,
      workflow: 'archon-review',
      parentRunId: null,
      item: PAUSED_RUN_ITEM,
    };
    const resolvedLine = {
      type: 'resolved',
      cursor: 'sql:3',
      project: PAUSED_RUN_ITEM.project,
      ref: PAUSED_RUN_ITEM.ref,
      runId: 'run-123',
      workflow: 'archon-review',
      parentRunId: null,
      occurrence: 'occ-1',
      reason: 'answered',
      answeredVia: 'cli',
      answeredBy: null,
      answeredFromRun: null,
      answeredAt: '2026-11-28T10:05:00.000Z',
    };
    const degradedLine = { type: 'degraded', reason: 'run_unreadable', cursor: 'sql:4' };
    const terminalLine = {
      type: 'terminal',
      cursor: 'sql:5',
      project: PAUSED_RUN_ITEM.project,
      runId: 'run-123',
      workflow: 'archon-review',
      parentRunId: null,
      status: 'failed',
      outcome: null,
      cause: null,
      reason: ['failed node: build'],
    };
    for (const line of [readyLine, attnLine, resolvedLine, degradedLine, terminalLine]) {
      expect(attentionStreamLineSchema.parse(line)).toBeDefined();
    }
  });
});

describe('claude-code-attention manifest & skill', () => {
  test('plugin manifest, hooks.json, and opt-in skill follow constraints', () => {
    const pluginJson = JSON.parse(
      readFileSync(join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8')
    ) as { name: string };
    expect(pluginJson.name).toBe('archon-attention');
    expect(pluginJson.name.startsWith('claude-')).toBe(false);

    expect(existsSync(join(PLUGIN_ROOT, 'archon-plugin.json'))).toBe(false);

    const hooksJson = JSON.parse(
      readFileSync(join(PLUGIN_ROOT, 'hooks', 'hooks.json'), 'utf8')
    ) as { modules: string[] };
    expect(hooksJson.modules).toEqual(['./register.ts']);

    const skillText = readFileSync(
      join(PLUGIN_ROOT, 'skills', 'archon-attention-auto', 'SKILL.md'),
      'utf8'
    );
    expect(skillText).toContain('disable-model-invocation: true');
    expect(skillText).toContain('AGENTS.md');
    expect(skillText).toContain('.archon/architecture.md');
  });
});

describe('claude-code-attention argv builders & CLI parsing', () => {
  test('builds pure argv arrays without shell and passes --protocol with --after', () => {
    expect(buildSnapshotArgv()).toEqual(['archon', 'workflow', 'attention', '--all', '--json']);
    expect(buildWatchArgv()).toEqual([
      'archon',
      'workflow',
      'attention',
      '--all',
      '--watch',
      '--protocol',
      '--json',
    ]);
    expect(buildWatchArgv('sql:42')).toEqual([
      'archon',
      'workflow',
      'attention',
      '--all',
      '--watch',
      '--protocol',
      '--json',
      '--after',
      'sql:42',
    ]);
  });

  test('builds argv for respond, answer --ref, multi_select --choose, and message form', () => {
    expect(buildAnswerArgv(PAUSED_RUN_ITEM, 'merge', 'ship it')).toEqual([
      'archon',
      'workflow',
      'respond',
      'run-123',
      'merge',
      '--occurrence',
      'occ-1',
      '--text',
      'ship it',
      '--json',
    ]);
    expect(buildAnswerArgv(ASK_ITEM, 'now', 'approved by doc')).toEqual([
      'archon',
      'workflow',
      'answer',
      '--ref',
      'ask:ask-99',
      '--choose',
      'now',
      '--text',
      'approved by doc',
      '--json',
    ]);
    expect(
      buildAnswerArgv(MULTI_SELECT_ITEM, {
        kind: 'choices',
        choices: ['lint', 'test'],
        text: 'recheck both',
      })
    ).toEqual([
      'archon',
      'workflow',
      'answer',
      'run-multi',
      '--occurrence',
      'occ-m1',
      '--choose',
      'lint',
      '--choose',
      'test',
      '--text',
      'recheck both',
      '--json',
    ]);
    expect(
      buildAnswerArgv(MESSAGE_ITEM, {
        kind: 'message',
        text: 'Ready for changelog.',
      })
    ).toEqual([
      'archon',
      'workflow',
      'answer',
      'run-msg',
      '--occurrence',
      'occ-msg1',
      '--text',
      'Ready for changelog.',
      '--json',
    ]);
  });

  test('validates declared choices, multi_select arrays, message text, and ambiguity', () => {
    expect(validateAnswerChoice(PAUSED_RUN_ITEM, 'merge')).toEqual({ ok: true });
    expect(validateAnswerChoice(PAUSED_RUN_ITEM, 'bogus').ok).toBe(false);
    expect(validateAnswerChoice(PAUSED_RUN_ITEM, 'other', '').ok).toBe(false);
    expect(validateAnswerChoice(PAUSED_RUN_ITEM, 'other', 'custom ruling')).toEqual({ ok: true });

    expect(validateAnswerSubmission(MULTI_SELECT_ITEM, { choices: ['lint', 'build'] })).toEqual({
      ok: true,
      submission: { kind: 'choices', choices: ['lint', 'build'] },
    });
    expect(validateAnswerSubmission(MULTI_SELECT_ITEM, { choices: [] }).ok).toBe(false);
    expect(validateAnswerSubmission(MULTI_SELECT_ITEM, { choices: ['lint', 'bogus'] }).ok).toBe(
      false
    );

    expect(validateAnswerSubmission(MESSAGE_ITEM, { text: '  ' }).ok).toBe(false);
    expect(validateAnswerSubmission(MESSAGE_ITEM, { choice: 'yes', text: 'hi' }).ok).toBe(false);
    expect(validateAnswerSubmission(MESSAGE_ITEM, { text: 'Confirmed' })).toEqual({
      ok: true,
      submission: { kind: 'message', text: 'Confirmed' },
    });

    const gateItem: AttentionQueueItem = {
      kind: 'awaiting_response',
      ref: 'run-g:occ-g',
      project: null,
      priority: false,
      revision: 1,
      labels: {},
      pausedAt: null,
      run: {
        id: 'run-g',
        workflow: 'deploy',
        parentRunId: null,
        context: { artifactsDir: null, transcript: null, workingPath: null, branch: null },
        node: 'gate',
        occurrence: 'occ-g',
      },
      message: 'Deploy to prod?',
    };
    expect(declaredChoicesForItem(gateItem).map(o => o.id)).toEqual(['approve', 'reject']);
    expect(validateAnswerChoice(gateItem, 'approve')).toEqual({ ok: true });
    expect(validateAnswerChoice(gateItem, 'merge').ok).toBe(false);

    // Ambiguous run_id when multiple open asks share one askedIn.runId
    const ask2: AttentionQueueItem = { ...ASK_ITEM, ref: 'ask:ask-100' };
    const ambigState = createQueueState();
    applySnapshot(ambigState, { ok: true, items: [ASK_ITEM, ask2] });
    expect(findItemByRefOrRunId(ambigState, undefined, 'run-999')).toEqual({
      kind: 'ambiguous',
      refs: ['ask:ask-99', 'ask:ask-100'],
    });
    expect(findItemByRefOrRunId(ambigState, 'ask:ask-100', 'run-999')).toEqual({
      kind: 'found',
      item: ask2,
    });
  });

  test('parses snapshot and answer CLI outputs cleanly and classifies SDK chunks', () => {
    const snap = parseSnapshotJson(
      JSON.stringify({ ok: true, items: [PAUSED_RUN_ITEM], degraded: [] })
    );
    expect(snap.ok).toBe(true);
    expect(snap.items?.length).toBe(1);

    expect(classifyProcessChunk({ stream: 'stdout', text: '{"type":"ready"}\n' })).toEqual({
      stdout: '{"type":"ready"}\n',
      stderr: '',
    });
    expect(classifyProcessChunk({ stream: 'stderr', text: 'warn: sqlite busy\n' })).toEqual({
      stdout: '',
      stderr: 'warn: sqlite busy\n',
    });

    const okAns = parseAnswerResult('run-123:occ-1', 'merge', {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, action: 'respond' }),
      stderr: '',
    });
    expect(okAns.ok).toBe(true);

    const errAns = parseAnswerResult('ask:ask-99', 'now', {
      exitCode: 1,
      stdout: JSON.stringify({ ok: false, error: 'already_answered', message: 'Already closed' }),
      stderr: '',
    });
    expect(errAns.ok).toBe(false);
    expect(errAns.message).toBe('Already closed');
  });
});

describe('claude-code-attention stream state & cursor tracking', () => {
  test('tracks staged snapshot reconciliation on ready, incremental stream, resolved removal, and cursor_invalid reset', () => {
    const state = createQueueState();
    applySnapshot(state, { ok: true, items: [PAUSED_RUN_ITEM] });
    expect(state.items.size).toBe(1);

    // Fresh connection without cursor reconciles open items at ready
    beginWatchConnection(state);
    applyStreamLine(state, {
      type: 'attention',
      cursor: 'sql:10',
      snapshot: true,
      item: ASK_ITEM,
    });
    // Still shows pre-ready state until ready arrives
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(true);
    applyStreamLine(state, { type: 'ready', cursor: 'sql:10' });
    // Now reconciled: PAUSED_RUN_ITEM was absent from fresh watch snapshot, ASK_ITEM remains
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(false);
    expect(state.items.has(ASK_ITEM.ref)).toBe(true);
    expect(state.watchReady).toBe(true);
    expect(state.connected).toBe(true);
    expect(state.committedCursor).toBe('sql:10');

    // Incremental update & partial JSON line
    const chunk1 = `${JSON.stringify({
      type: 'attention',
      cursor: 'sql:11',
      snapshot: false,
      item: PAUSED_RUN_ITEM,
    })}\n{"type":"resol`;
    const split1 = splitJsonLines('', chunk1);
    expect(split1.lines.length).toBe(1);
    for (const raw of split1.lines) {
      const line = parseStreamLine(raw);
      if (line) applyStreamLine(state, line);
    }
    expect(state.items.size).toBe(2);
    expect(getSortedOpenItems(state)[0]?.ref).toBe('run-123:occ-1');

    const chunk2 = `ved","cursor":"sql:12","ref":"run-123:occ-1","reason":"answered"}\n${JSON.stringify(
      {
        type: 'degraded',
        cursor: 'sql:12',
        reason: 'run_unreadable',
      }
    )}\n`;
    const split2 = splitJsonLines(split1.remainder, chunk2);
    expect(split2.lines.length).toBe(2);
    for (const raw of split2.lines) {
      const line = parseStreamLine(raw);
      if (line) applyStreamLine(state, line);
    }
    expect(state.items.has('run-123:occ-1')).toBe(false);
    expect(state.committedCursor).toBe('sql:11');
    expect(state.degradedReason).toBe('run_unreadable');

    // Failed pre-ready reconnect keeps existing items intact
    beginWatchConnection(state);
    applyStreamLine(state, {
      type: 'attention',
      cursor: 'sql:13',
      snapshot: true,
      item: MESSAGE_ITEM,
    });
    endWatchConnection(state);
    expect(state.items.has(ASK_ITEM.ref)).toBe(true);
    expect(state.items.has(MESSAGE_ITEM.ref)).toBe(false);

    const inv = applyStreamLine(state, { type: 'error', error: 'cursor_invalid' });
    expect(inv.cursorInvalid).toBe(true);
    expect(state.committedCursor).toBeUndefined();
    expect(nextBackoffMs(0)).toBe(1000);
    expect(nextBackoffMs(2)).toBe(4000);
    expect(nextBackoffMs(20)).toBe(30_000);
  });

  test('stages the open set on cursor reconnects too and drops items absent from it at ready', () => {
    const state = createQueueState();
    applySnapshot(state, { ok: true, items: [PAUSED_RUN_ITEM, ASK_ITEM] });

    // A reconnect resumes from a cursor, yet the watch still sends its current open set first.
    beginWatchConnection(state);
    applyStreamLine(state, {
      type: 'attention',
      cursor: 'sql:21',
      snapshot: true,
      item: ASK_ITEM,
    });
    // Before ready the installed set is untouched.
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(true);
    applyStreamLine(state, { type: 'ready', cursor: 'sql:21' });
    // PAUSED_RUN_ITEM closed before the watch read its open set, so replay never sent a resolved line.
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(false);
    expect(state.items.has(ASK_ITEM.ref)).toBe(true);
  });

  test('a list read from before a cursorless ready cannot restore an item that ready removed', () => {
    const state = createQueueState();
    applySnapshot(state, { ok: true, items: [PAUSED_RUN_ITEM, ASK_ITEM] });
    const epochAtReadStart = state.watchEpoch;

    beginWatchConnection(state);
    applyStreamLine(state, {
      type: 'attention',
      cursor: 'sql:30',
      snapshot: true,
      item: ASK_ITEM,
    });
    applyStreamLine(state, { type: 'ready', cursor: 'sql:30' });
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(false);

    // The list read started before ready and still lists the closed item.
    const applied = applySnapshotIfCurrent(
      state,
      { ok: true, items: [PAUSED_RUN_ITEM, ASK_ITEM] },
      epochAtReadStart
    );
    expect(applied).toBe(false);
    expect(state.items.has(PAUSED_RUN_ITEM.ref)).toBe(false);
    expect(state.items.has(ASK_ITEM.ref)).toBe(true);

    // With no ready during the read, the same snapshot applies.
    const steady = createQueueState();
    applySnapshot(steady, { ok: true, items: [ASK_ITEM] });
    expect(
      applySnapshotIfCurrent(steady, { ok: true, items: [PAUSED_RUN_ITEM] }, steady.watchEpoch)
    ).toBe(true);
    expect(steady.items.has(PAUSED_RUN_ITEM.ref)).toBe(true);
  });

  test('a list read that outlives a pre-ready watch cannot resurrect the watch snapshot items', () => {
    const state = createQueueState();
    beginWatchConnection(state);
    const bufferedSnapshotLine: AttentionStreamLine = {
      type: 'attention',
      cursor: 'sql:40',
      snapshot: true,
      item: ASK_ITEM,
    };
    applyStreamLine(state, bufferedSnapshotLine);
    // The watch ended before `ready`, so its staged set was dropped.
    endWatchConnection(state);

    // The list read that was in flight returns without A.
    expect(
      applySnapshotIfCurrent(state, { ok: true, items: [MESSAGE_ITEM] }, state.watchEpoch)
    ).toBe(true);
    replayBufferedStreamLines(state, [bufferedSnapshotLine]);
    expect(state.items.has(ASK_ITEM.ref)).toBe(false);
    expect(state.items.has(MESSAGE_ITEM.ref)).toBe(true);
  });

  test('fetchAttentionSnapshot and submitAttentionAnswer handle CLI runs', async () => {
    const recordedArgvs: string[][] = [];
    const mockMod = {
      process: {
        async run(argv: string[]) {
          recordedArgvs.push(argv);
          if (argv.includes('attention')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, items: [ASK_ITEM] }),
              stderr: '',
            };
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, settled: true }), stderr: '' };
        },
      },
    };
    const snap = await fetchAttentionSnapshot(mockMod);
    expect(snap.ok).toBe(true);
    const lookup = findItemByRefOrRunId(
      { ...createQueueState(), items: new Map([[ASK_ITEM.ref, ASK_ITEM]]) },
      undefined,
      'run-999'
    );
    expect(lookup).toEqual({ kind: 'found', item: ASK_ITEM });

    const rejected = await submitAttentionAnswer(mockMod, ASK_ITEM, 'undeclared');
    expect(rejected.ok).toBe(false);
    expect(recordedArgvs.length).toBe(1);

    const ok = await submitAttentionAnswer(mockMod, ASK_ITEM, 'now', 'policy allows');
    expect(ok.ok).toBe(true);
    expect(recordedArgvs[1]).toEqual([
      'archon',
      'workflow',
      'answer',
      '--ref',
      'ask:ask-99',
      '--choose',
      'now',
      '--text',
      'policy allows',
      '--json',
    ]);
  });
});

interface RecordedHook {
  event: string;
  matcher?: Record<string, unknown>;
  fn: ($: ModApi, e: unknown, next: (ev: unknown) => Promise<unknown> | unknown) => unknown;
}

interface RenderedNode {
  type: string;
  props?: {
    key?: string;
    children?: unknown[];
    onPress?: () => unknown;
    onSubmit?: (value: string) => unknown;
    onInput?: (value: string) => unknown;
  };
}

function findElement(node: unknown, pred: (n: RenderedNode) => boolean): RenderedNode | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const candidate = node as RenderedNode;
  if (pred(candidate)) return candidate;
  const children = candidate.props?.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const hit = findElement(child, pred);
      if (hit) return hit;
    }
  }
  return undefined;
}

describe('claude-code-attention mod register(on) integration', () => {
  test('uses { argv } for spawn, reads stdout chunks, renders message/multi_select/select confirm, reports fallback errors, and prevents snapshot race', async () => {
    const handlers: RecordedHook[] = [];
    const onRegistrar: ModHookRegistrar = ((
      event: string,
      matcherOrFn: unknown,
      maybeFn?: unknown
    ) => {
      if (typeof matcherOrFn === 'function') {
        handlers.push({
          event,
          fn: matcherOrFn as RecordedHook['fn'],
        });
      } else if (typeof maybeFn === 'function') {
        handlers.push({
          event,
          matcher: matcherOrFn as Record<string, unknown>,
          fn: maybeFn as RecordedHook['fn'],
        });
      }
    }) as ModHookRegistrar;
    register(onRegistrar);

    const registeredCommands: unknown[] = [];
    const registeredTools: unknown[] = [];
    const executedArgvs: string[][] = [];
    const spawnRequests: Array<{ argv: string[] }> = [];
    const toasts: string[] = [];
    let openedPane: unknown = null;
    let panePlaced = true;
    let invalidations = 0;
    let pushStreamChunk!: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void;
    let finishStream!: () => void;

    const streamDone = new Promise<void>(resolve => {
      finishStream = resolve;
    });

    const $: ModApi = {
      command: {
        register: async def => {
          registeredCommands.push(def);
        },
      },
      tool: {
        register: async def => {
          registeredTools.push(def);
        },
      },
      process: {
        run: async argv => {
          executedArgvs.push(argv);
          if (argv.includes('attention')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                items: [PAUSED_RUN_ITEM, MULTI_SELECT_ITEM, MESSAGE_ITEM, ASK_ITEM],
              }),
              stderr: '',
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, action: 'respond' }),
            stderr: '',
          };
        },
        spawn: req => {
          spawnRequests.push(req);
          return {
            result: Promise.resolve({ code: 0, signal: null }),
            async *[Symbol.asyncIterator]() {
              yield {
                stream: 'stdout' as const,
                text: `${JSON.stringify({ type: 'attention', cursor: 'sql:1', snapshot: true, item: PAUSED_RUN_ITEM })}\n${JSON.stringify({ type: 'attention', cursor: 'sql:1', snapshot: true, item: MULTI_SELECT_ITEM })}\n${JSON.stringify({ type: 'attention', cursor: 'sql:1', snapshot: true, item: MESSAGE_ITEM })}\n${JSON.stringify({ type: 'attention', cursor: 'sql:1', snapshot: true, item: ASK_ITEM })}\n${JSON.stringify({ type: 'ready', cursor: 'sql:1' })}\n`,
              };
              yield { stream: 'stderr' as const, text: 'diagnostic log that must not parse\n' };
              await new Promise<void>(resolve => {
                pushStreamChunk = () => {
                  resolve();
                };
              });
              yield {
                stream: 'stdout' as const,
                text: `${JSON.stringify({ type: 'resolved', cursor: 'sql:2', ref: ASK_ITEM.ref, reason: 'answered' })}\n`,
              };
              await streamDone;
            },
          };
        },
      },
      clock: {
        after: () => ({ cancel: () => undefined }),
      },
      ui: {
        open: async opts => {
          openedPane = opts;
          return { isPlaced: panePlaced };
        },
        invalidate: () => {
          invalidations += 1;
        },
        toast: msg => {
          toasts.push(msg);
        },
        resolve: () => ({
          Box: props => ({ type: 'Box', props }),
          Text: props => ({ type: 'Text', props }),
          Button: props => ({ type: 'Button', props }),
          Input: props => ({ type: 'Input', props }),
        }),
      },
    };

    const startHook = handlers.find(h => h.event === 'session.start');
    expect(startHook).toBeDefined();
    await startHook?.fn($, { surface: 'terminal' }, async e => e);
    expect(registeredCommands.length).toBe(1);
    expect(registeredTools.length).toBe(1);
    expect(spawnRequests[0]?.argv).toEqual([
      'archon',
      'workflow',
      'attention',
      '--all',
      '--watch',
      '--protocol',
      '--json',
    ]);

    const cmdHook = handlers.find(
      h => h.event === 'command.run' && h.matcher?.command === 'archon-attention'
    );
    await cmdHook?.fn($, { args: '' }, async e => e);
    expect(openedPane).toEqual({
      id: 'archon-attention',
      title: 'Archon Attention',
      focus: true,
      closeOnEscape: true,
    });

    const renderHook = handlers.find(
      h => h.event === 'ui.render' && h.matcher?.component === 'Pane'
    );
    const invokeRender = (e: ModUiRenderEvent) =>
      Promise.resolve(renderHook?.fn($, e, async ev => ev));

    // 1. Select confirm flow
    const tree1 = await invokeRender({ requestId: 'archon-attention' });
    const mergeBtn = findElement(
      tree1,
      n => n.type === 'Button' && n.props?.key === 'choose-run-123:occ-1-merge'
    );
    expect(mergeBtn).toBeDefined();
    mergeBtn?.props?.onPress?.();
    expect(executedArgvs.filter(a => a.includes('respond')).length).toBe(0);

    const tree2 = await invokeRender({ requestId: 'archon-attention' });
    const confirmBtn = findElement(
      tree2,
      n => n.type === 'Button' && n.props?.key === 'confirm-run-123:occ-1-merge'
    );
    expect(confirmBtn).toBeDefined();
    await confirmBtn?.props?.onPress?.();
    expect(executedArgvs.some(a => a.includes('respond') && a.includes('merge'))).toBe(true);
    expect(toasts.some(t => t.includes('merge'))).toBe(true);

    // 2. Multi-select toggle + confirm flow
    const tree3 = await invokeRender({ requestId: 'archon-attention' });
    findElement(
      tree3,
      n => n.type === 'Button' && n.props?.key === 'toggle-run-multi:occ-m1-lint'
    )?.props?.onPress?.();
    findElement(
      tree3,
      n => n.type === 'Button' && n.props?.key === 'toggle-run-multi:occ-m1-test'
    )?.props?.onPress?.();
    const tree4 = await invokeRender({ requestId: 'archon-attention' });
    findElement(
      tree4,
      n => n.type === 'Button' && n.props?.key === 'submit-multi-run-multi:occ-m1'
    )?.props?.onPress?.();
    const tree5 = await invokeRender({ requestId: 'archon-attention' });
    await findElement(
      tree5,
      n => n.type === 'Button' && n.props?.key === 'confirm-run-multi:occ-m1-lint+test'
    )?.props?.onPress?.();
    expect(
      executedArgvs.some(
        a =>
          a.includes('run-multi') &&
          a.includes('--choose') &&
          a.includes('lint') &&
          a.includes('test')
      )
    ).toBe(true);

    // 3. Message form: editing the draft after a confirmation opens must drop that confirmation.
    const tree6 = await invokeRender({ requestId: 'archon-attention' });
    const msgInput = findElement(
      tree6,
      n => n.type === 'Input' && n.props?.key === 'ruling-run-msg:occ-msg1'
    );
    expect(msgInput).toBeDefined();
    msgInput?.props?.onSubmit?.('Ship release v0.18');
    const tree7 = await invokeRender({ requestId: 'archon-attention' });
    expect(
      findElement(
        tree7,
        n => n.type === 'Button' && n.props?.key === 'confirm-run-msg:occ-msg1-message'
      )
    ).toBeDefined();

    // Editing the visible draft drops the stale confirmation that would send the old text.
    findElement(
      tree7,
      n => n.type === 'Input' && n.props?.key === 'ruling-run-msg:occ-msg1'
    )?.props?.onInput?.('rewritten draft');
    const afterEdit = await invokeRender({ requestId: 'archon-attention' });
    expect(
      findElement(
        afterEdit,
        n => n.type === 'Button' && n.props?.key === 'confirm-run-msg:occ-msg1-message'
      )
    ).toBeUndefined();

    // Re-submitting the exact text, then leaving it unchanged, keeps the confirmation.
    findElement(
      afterEdit,
      n => n.type === 'Input' && n.props?.key === 'ruling-run-msg:occ-msg1'
    )?.props?.onSubmit?.('Ship release v0.18');
    const restaged = await invokeRender({ requestId: 'archon-attention' });
    findElement(
      restaged,
      n => n.type === 'Input' && n.props?.key === 'ruling-run-msg:occ-msg1'
    )?.props?.onInput?.('Ship release v0.18');
    const unchanged = await invokeRender({ requestId: 'archon-attention' });
    await findElement(
      unchanged,
      n => n.type === 'Button' && n.props?.key === 'confirm-run-msg:occ-msg1-message'
    )?.props?.onPress?.();
    expect(
      executedArgvs.some(
        a => a.includes('run-msg') && a.includes('--text') && a.includes('Ship release v0.18')
      )
    ).toBe(true);

    // 4. answer_attention answers only at tool.run; tool.call would run before the permission prompt.
    expect(
      handlers.some(
        h =>
          h.event === 'tool.call' && h.matcher?.tool === 'mcp__archon-attention__answer_attention'
      )
    ).toBe(false);
    const toolHook = handlers.find(
      h => h.event === 'tool.run' && h.matcher?.tool === 'mcp__archon-attention__answer_attention'
    );
    expect(toolHook).toBeDefined();
    executedArgvs.length = 0;
    const prevRun = $.process.run;

    const callTool = (ev: ModToolCallEvent) =>
      Promise.resolve(toolHook?.fn($, ev, async x => x) as { result: string });

    // Refused call: the operator denies before tool.run, so the handler never runs.
    expect(executedArgvs.length).toBe(0);

    // Allowed call reaches the handler and is validated.
    const refusedRes = JSON.parse(
      (await callTool({ ref: 'ask:ask-99', choice: 'nonexistent' })).result
    ) as { ok: boolean; error: string };
    expect(refusedRes.ok).toBe(false);
    expect(refusedRes.error).toContain('not declared');
    expect(executedArgvs.filter(a => a.includes('answer')).length).toBe(0);

    // Ambiguous run_id when two open asks share one run
    $.process.run = async argv => {
      executedArgvs.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          items: [
            ASK_ITEM,
            {
              ...ASK_ITEM,
              ref: 'ask:ask-201',
              askedIn: { ...ASK_ITEM.askedIn, runId: 'run-ambig' },
            },
            {
              ...ASK_ITEM,
              ref: 'ask:ask-202',
              askedIn: { ...ASK_ITEM.askedIn, runId: 'run-ambig' },
            },
          ],
        }),
        stderr: '',
      };
    };
    const ambigRes = JSON.parse(
      (await callTool({ run_id: 'run-ambig', choice: 'now', text: 'ok' })).result
    ) as { ok: boolean; error: string; refs?: string[] };
    expect(ambigRes.ok).toBe(false);
    expect(ambigRes.refs).toEqual(['ask:ask-201', 'ask:ask-202']);

    $.process.run = async argv => {
      executedArgvs.push(argv);
      if (argv.includes('attention')) {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, items: [ASK_ITEM] }), stderr: '' };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, settled: true }), stderr: '' };
    };
    const validRes = JSON.parse(
      (await callTool({ ref: 'ask:ask-99', choice: 'now', text: 'justified' })).result
    ) as { ok: boolean };
    expect(validRes.ok).toBe(true);
    expect(
      executedArgvs.some(
        a => a.includes('answer') && a.includes('--ref') && a.includes('ask:ask-99')
      )
    ).toBe(true);

    // Non-drawing fallback surfaces snapshot failures instead of saying no items
    panePlaced = false;
    $.process.run = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'archon: command not found',
    });
    const summaryRes = (await cmdHook?.fn($, { args: '' }, async e => e)) as { text?: string };
    expect(summaryRes.text).toContain('Error:');
    expect(summaryRes.text).toContain('archon: command not found');
    expect(summaryRes.text).not.toContain('No open Archon attention items.');

    // Stream event arriving while refreshSnapshotOnly awaits fetchAttentionSnapshot is replayed on top
    // First seed ASK_ITEM and another open PAUSED_RUN_ITEM, then let resolved(ASK_ITEM) arrive
    // mid-snapshot so ASK_ITEM stays closed once snapshot finishes.
    $.process.run = async argv => {
      if (argv.includes('attention')) {
        pushStreamChunk({ stream: 'stdout', text: '' });
        await new Promise(resolve => setTimeout(resolve, 10));
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, items: [ASK_ITEM, PAUSED_RUN_ITEM] }),
          stderr: '',
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, action: 'respond' }), stderr: '' };
    };
    await cmdHook?.fn($, { args: '' }, async e => e);
    const afterRaceTree = await invokeRender({ requestId: 'archon-attention' });
    expect(
      findElement(afterRaceTree, n => n.type === 'Box' && n.props?.key === 'card-ask:ask-99')
    ).toBeUndefined();
    expect(
      findElement(afterRaceTree, n => n.type === 'Box' && n.props?.key === 'card-run-123:occ-1')
    ).toBeDefined();

    $.process.run = prevRun;
    expect(invalidations).toBeGreaterThan(0);
    finishStream();
    const endHook = handlers.find(h => h.event === 'session.end');
    await endHook?.fn($, {}, async e => e);
  });
});
