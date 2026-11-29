import { buildWatchArgv, fetchAttentionSnapshot, submitAttentionAnswer } from './archon-cli';
import {
  type AnswerSubmission,
  type AttentionOption,
  type AttentionQueueItem,
  type AttentionStreamLine,
  applySnapshotIfCurrent,
  applyStreamLine,
  beginWatchConnection,
  createQueueState,
  declaredChoicesForItem,
  endWatchConnection,
  findItemByRefOrRunId,
  getSortedOpenItems,
  isAnswerableItem,
  nextBackoffMs,
  parseStreamLine,
  splitJsonLines,
  validateAnswerSubmission,
} from './queue-state';

const PANE_ID = 'archon-attention';
const COMMAND_NAME = 'archon-attention';
const TOOL_NAME = 'answer_attention';
const FULL_TOOL_NAME = 'mcp__archon-attention__answer_attention';
const MAX_STDERR_CHARS = 1024;

interface PendingConfirmation {
  ref: string;
  submission: AnswerSubmission;
  displayLabel: string;
}

export interface ModProcessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ModProcessSpawnRequest {
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface ModProcessChunk {
  stream: 'stdout' | 'stderr';
  text: string;
}

export interface ModProcessSpawnResult {
  /** The child's exit status, or null when a signal ended it. */
  code: number | null;
  /** What ended the child from outside, or null when it exited on its own. */
  signal: string | null;
}

export interface ModProcessStream extends AsyncIterable<ModProcessChunk | string> {
  /** Resolves with how the child ended once the stream has been read to its end. */
  result: Promise<ModProcessSpawnResult>;
}

export interface ModUiOpenOptions {
  id: string;
  title: string;
  focus?: boolean;
  closeOnEscape?: boolean;
  placement?: 'dock' | 'inline';
  rows?: number;
}

export interface ModUiElements {
  Box: (props: Record<string, unknown>) => unknown;
  Text: (props: Record<string, unknown>) => unknown;
  Button: (props: Record<string, unknown>) => unknown;
  Input: (props: Record<string, unknown>) => unknown;
}

export interface ModApi {
  command: {
    register(def: { name: string; description: string; immediate?: boolean }): Promise<void>;
  };
  tool: {
    register(def: {
      name: string;
      description: string;
      isDeferred?: boolean;
      inputSchema: Record<string, unknown>;
    }): Promise<void>;
  };
  process: {
    run(argv: string[], init?: { cwd?: string; timeoutMs?: number }): Promise<ModProcessRunResult>;
    spawn(req: ModProcessSpawnRequest): ModProcessStream;
  };
  clock: {
    after(ms: number, fn: () => void): { cancel(): void };
  };
  ui: {
    open(opts: ModUiOpenOptions): Promise<{ isPlaced?: boolean } | undefined>;
    invalidate(event: string): void;
    toast(message: string): void;
    resolve(event: ModUiRenderEvent): ModUiElements;
  };
}

export interface ModUiRenderEvent {
  requestId?: string;
  component?: string;
}

export interface ModToolCallEvent {
  ref?: unknown;
  run_id?: unknown;
  choice?: unknown;
  choices?: unknown;
  text?: unknown;
}

export type ModNextFn<TEvent = Record<string, unknown>> = (e: TEvent) => Promise<unknown> | unknown;

export interface ModHookRegistrar {
  (
    event: 'session.start' | 'session.end',
    handler: ($: ModApi, e: Record<string, unknown>, next: ModNextFn) => Promise<unknown> | unknown
  ): void;
  (
    event: 'command.run',
    matcher: { command: string },
    handler: (
      $: ModApi,
      e: { args?: string },
      next: ModNextFn<{ args?: string }>
    ) => Promise<unknown> | unknown
  ): void;
  (
    event: 'tool.run',
    matcher: { tool: string },
    handler: (
      $: ModApi,
      e: ModToolCallEvent,
      next: ModNextFn<ModToolCallEvent>
    ) => Promise<unknown> | unknown
  ): void;
  (
    event: 'ui.render',
    matcher: { component: string },
    handler: (
      $: ModApi,
      e: ModUiRenderEvent,
      next: ModNextFn<ModUiRenderEvent>
    ) => Promise<unknown> | unknown
  ): void;
}

const state = createQueueState();
const rulingDrafts = new Map<string, string>();
const multiSelectDrafts = new Map<string, Set<string>>();
let pendingConfirm: PendingConfirmation | null = null;
let statusNotice: string | null = null;
let watchGeneration = 0;
let reconnectTimer: { cancel(): void } | null = null;
let inFlightSnapshotStreamBuffer: AttentionStreamLine[] | null = null;

function formatPlainSummary(): string {
  const items = getSortedOpenItems(state);
  const lines: string[] = [];
  if (state.degradedReason) {
    lines.push(`Degraded: ${state.degradedReason}`);
  }
  if (state.lastError) {
    lines.push(`Error: ${state.lastError}`);
  }
  if (items.length === 0) {
    if (lines.length === 0) {
      return 'No open Archon attention items.';
    }
    return lines.join('\n');
  }
  lines.push(`Open Archon attention items (${items.length}):`);
  for (const item of items) {
    const label = item.item?.key ?? item.run?.workflow ?? item.askedIn?.workflow ?? item.ref;
    const summary = item.message ?? item.summary ?? item.detail ?? item.kind;
    const rec = item.recommendation ? ` [rec: ${item.recommendation.option}]` : '';
    lines.push(`- ${label} (${item.ref}): ${summary}${rec}`);
  }
  return lines.join('\n');
}

function collectEvidencePaths(item: AttentionQueueItem): string[] {
  const paths: string[] = [];
  if (item.run?.context?.branch) {
    paths.push(`branch: ${item.run.context.branch}`);
  }
  if (item.run?.context?.transcript) {
    paths.push(`transcript: ${item.run.context.transcript}`);
  }
  if (item.run?.context?.artifactsDir) {
    paths.push(`artifacts: ${item.run.context.artifactsDir}`);
  }
  for (const art of item.artifacts ?? []) {
    paths.push(`artifact: ${art.path} (${art.run_id})`);
  }
  return paths;
}

function stopWatchLoop(): void {
  watchGeneration += 1;
  if (reconnectTimer !== null) {
    reconnectTimer.cancel();
    reconnectTimer = null;
  }
  inFlightSnapshotStreamBuffer = null;
}

export function classifyProcessChunk(chunk: unknown): { stdout: string; stderr: string } {
  if (typeof chunk === 'string') return { stdout: chunk, stderr: '' };
  if (chunk === null || typeof chunk !== 'object') return { stdout: '', stderr: '' };
  const record = chunk as { stream?: unknown; text?: unknown };
  if (typeof record.text !== 'string') return { stdout: '', stderr: '' };
  if (record.stream === 'stdout') return { stdout: record.text, stderr: '' };
  if (record.stream === 'stderr') return { stdout: '', stderr: record.text };
  return { stdout: '', stderr: '' };
}

function processWatchChunk(
  buffer: string,
  text: string
): { remainder: string; sawCursorInvalid: boolean; shouldRedraw: boolean } {
  const split = splitJsonLines(buffer, text);
  let sawCursorInvalid = false;
  let shouldRedraw = false;
  for (const rawLine of split.lines) {
    const parsed = parseStreamLine(rawLine);
    if (!parsed) continue;
    if (inFlightSnapshotStreamBuffer !== null) {
      inFlightSnapshotStreamBuffer.push(parsed);
    }
    const outcome = applyStreamLine(state, parsed);
    if (outcome.cursorInvalid) sawCursorInvalid = true;
    if (outcome.changed) shouldRedraw = true;
  }
  return { remainder: split.remainder, sawCursorInvalid, shouldRedraw };
}

function scheduleWatchReconnect(
  $: ModApi,
  generation: number,
  attempt: number,
  sawCursorInvalid: boolean
): void {
  const nextAttempt = sawCursorInvalid ? 0 : attempt + 1;
  const delayMs = sawCursorInvalid ? 250 : nextBackoffMs(attempt);
  reconnectTimer = $.clock.after(delayMs, () => {
    reconnectTimer = null;
    if (generation !== watchGeneration) return;
    void refreshSnapshotAndWatch($, generation, nextAttempt);
  });
}

async function consumeWatchStream(
  $: ModApi,
  generation: number
): Promise<{ sawCursorInvalid: boolean; stderr: string; exit: ModProcessSpawnResult | null }> {
  beginWatchConnection(state);
  const argv = buildWatchArgv(state.committedCursor);
  let buffer = '';
  let stderr = '';
  let sawCursorInvalid = false;
  const stream = $.process.spawn({ argv });
  for await (const chunk of stream) {
    if (generation !== watchGeneration) {
      return { sawCursorInvalid, stderr: stderr.trim(), exit: null };
    }
    const classified = classifyProcessChunk(chunk);
    if (classified.stderr.length > 0) {
      stderr = (stderr + classified.stderr).slice(-MAX_STDERR_CHARS);
    }
    if (classified.stdout.length === 0) continue;
    const processed = processWatchChunk(buffer, classified.stdout);
    buffer = processed.remainder;
    if (processed.sawCursorInvalid) sawCursorInvalid = true;
    if (processed.shouldRedraw) $.ui.invalidate('ui.render');
  }
  // The active stream drained; read how it ended so a crash is not silent.
  const exit = await stream.result;
  return { sawCursorInvalid, stderr: stderr.trim(), exit };
}

function watchExitDiagnostic(exit: ModProcessSpawnResult | null, stderr: string): string | null {
  if (exit === null) return null;
  const ended =
    exit.signal !== null
      ? `signal ${exit.signal}`
      : exit.code !== null && exit.code !== 0
        ? `exit code ${String(exit.code)}`
        : null;
  if (ended === null) return null;
  return stderr.length > 0 ? `watch ended with ${ended}: ${stderr}` : `watch ended with ${ended}`;
}

async function runWatchConnection($: ModApi, generation: number, attempt: number): Promise<void> {
  if (generation !== watchGeneration) return;
  let sawCursorInvalid = false;
  try {
    const outcome = await consumeWatchStream($, generation);
    // A stale watch's diagnostics must not overwrite the replacement's state.
    if (generation !== watchGeneration) return;
    sawCursorInvalid = outcome.sawCursorInvalid;
    const exitError = watchExitDiagnostic(outcome.exit, outcome.stderr);
    if (exitError !== null) {
      state.lastError = exitError;
    } else if (!state.watchReady && outcome.stderr.length > 0) {
      state.lastError = outcome.stderr;
    }
  } catch (error) {
    if (generation !== watchGeneration) return;
    state.lastError = error instanceof Error ? error.message : String(error);
  }
  if (generation !== watchGeneration) return;
  endWatchConnection(state);
  $.ui.invalidate('ui.render');
  scheduleWatchReconnect($, generation, attempt, sawCursorInvalid);
}

async function applySnapshotSafely($: ModApi): Promise<void> {
  const buffer: AttentionStreamLine[] = [];
  inFlightSnapshotStreamBuffer = buffer;
  try {
    const epochAtReadStart = state.watchEpoch;
    const snapshot = await fetchAttentionSnapshot($);
    if (inFlightSnapshotStreamBuffer !== buffer) return;
    // A `ready` during the read already installed the watch's open set; the older list must
    // not resurrect an item that `ready` removed.
    if (!applySnapshotIfCurrent(state, snapshot, epochAtReadStart)) return;
    for (const line of buffer) {
      applyStreamLine(state, line);
    }
  } finally {
    if (inFlightSnapshotStreamBuffer === buffer) {
      inFlightSnapshotStreamBuffer = null;
    }
  }
}

async function refreshSnapshotAndWatch(
  $: ModApi,
  generation: number,
  attempt: number
): Promise<void> {
  if (generation !== watchGeneration) return;
  await applySnapshotSafely($);
  if (generation !== watchGeneration) return;
  $.ui.invalidate('ui.render');
  await runWatchConnection($, generation, attempt);
}

async function refreshSnapshotOnly($: ModApi): Promise<void> {
  await applySnapshotSafely($);
  $.ui.invalidate('ui.render');
}

function submissionInputFromAnswer(submission: AnswerSubmission) {
  switch (submission.kind) {
    case 'message':
      return { text: submission.text };
    case 'choices':
      return { choices: submission.choices, text: submission.text };
    case 'choice':
      return { choice: submission.choice, text: submission.text };
  }
}

async function performConfirmedAnswer(
  $: ModApi,
  item: AttentionQueueItem,
  submission: AnswerSubmission
): Promise<void> {
  const result = await submitAttentionAnswer($, item, submissionInputFromAnswer(submission));
  pendingConfirm = null;
  statusNotice = result.message;
  if (result.ok) {
    rulingDrafts.delete(item.ref);
    multiSelectDrafts.delete(item.ref);
    state.items.delete(item.ref);
    $.ui.toast(result.message);
  } else {
    state.lastError = result.message;
    $.ui.toast(`Refused: ${result.message}`);
  }
  $.ui.invalidate('ui.render');
}

function renderCardDetails(ui: ModUiElements, item: AttentionQueueItem): unknown[] {
  const { Text } = ui;
  const lines: unknown[] = [];
  const headerParts = [
    item.project?.name ?? 'unscoped',
    item.item?.key ?? item.run?.workflow ?? item.askedIn?.workflow ?? item.kind,
    item.ref,
  ];
  lines.push(Text({ bold: true, children: [headerParts.join(' · ')] }));
  if (item.item?.title) lines.push(Text({ children: [item.item.title] }));
  if (item.message) lines.push(Text({ children: [item.message] }));
  if (item.context) {
    lines.push(Text({ dimColor: true, children: [`Why it matters: ${item.context}`] }));
  }
  if (item.recommendation) {
    const conf = item.recommendation.confidence ? ` (${item.recommendation.confidence})` : '';
    lines.push(
      Text({
        color: 'cyan',
        children: [
          `Recommended: ${item.recommendation.option}${conf} — ${item.recommendation.why}`,
        ],
      })
    );
  } else if (item.noRecommendation) {
    lines.push(Text({ dimColor: true, children: [`No recommendation: ${item.noRecommendation}`] }));
  }
  if (item.deadline) {
    lines.push(Text({ color: 'yellow', children: [`Overdue since: ${item.deadline}`] }));
  }
  if (item.summary) lines.push(Text({ dimColor: true, children: [item.summary] }));
  for (const pathLine of collectEvidencePaths(item)) {
    lines.push(Text({ dimColor: true, children: [pathLine] }));
  }
  return lines;
}

function renderConfirmationRow(
  $: ModApi,
  ui: ModUiElements,
  item: AttentionQueueItem,
  pending: PendingConfirmation
): unknown {
  const { Box, Text, Button } = ui;
  const suffix =
    pending.submission.kind === 'message'
      ? 'message'
      : pending.submission.kind === 'choices'
        ? pending.submission.choices.join('+')
        : pending.submission.choice;
  return Box({
    flexDirection: 'row',
    columnGap: 1,
    children: [
      Text({ color: 'yellow', children: [`Confirm '${pending.displayLabel}' on ${item.ref}?`] }),
      Button({
        key: `confirm-${item.ref}-${suffix}`,
        label: `Confirm ${pending.displayLabel}`,
        variant: 'primary',
        onPress: async () => {
          await performConfirmedAnswer($, item, pending.submission);
        },
      }),
      Button({
        key: `cancel-${item.ref}`,
        label: 'Cancel',
        variant: 'secondary',
        onPress: () => {
          pendingConfirm = null;
          $.ui.invalidate('ui.render');
        },
      }),
    ],
  });
}

function toggleMultiSelectOption(itemRef: string, optionId: string): void {
  const current = multiSelectDrafts.get(itemRef) ?? new Set<string>();
  if (current.has(optionId)) current.delete(optionId);
  else current.add(optionId);
  multiSelectDrafts.set(itemRef, current);
}

function formatOptionDescription(opt: AttentionOption): string {
  const detailParts = [opt.id];
  if (opt.label && opt.label !== opt.id) detailParts.push(`(${opt.label})`);
  if (opt.does) detailParts.push(`— ${opt.does}`);
  if (opt.cost) detailParts.push(`[cost: ${opt.cost}]`);
  return `• ${detailParts.join(' ')}`;
}

function stagePendingSubmission(
  $: ModApi,
  item: AttentionQueueItem,
  input: { choice?: string; choices?: string[]; text?: string },
  displayLabel: string
): void {
  const check = validateAnswerSubmission(item, input);
  if (!check.ok) {
    state.lastError = check.error;
    $.ui.invalidate('ui.render');
    return;
  }
  state.lastError = null;
  pendingConfirm = {
    ref: item.ref,
    submission: check.submission,
    displayLabel,
  };
  $.ui.invalidate('ui.render');
}

function renderMessageSubmitRow($: ModApi, ui: ModUiElements, item: AttentionQueueItem): unknown {
  const { Box, Button } = ui;
  return Box({
    flexDirection: 'row',
    columnGap: 1,
    children: [
      Button({
        key: `submit-message-${item.ref}`,
        label: 'Submit reply',
        variant: 'primary',
        onPress: () => {
          stagePendingSubmission($, item, { text: rulingDrafts.get(item.ref) ?? '' }, 'reply');
        },
      }),
    ],
  });
}

function renderMultiSelectRow(
  $: ModApi,
  ui: ModUiElements,
  item: AttentionQueueItem,
  choices: readonly AttentionOption[]
): unknown {
  const { Box, Button } = ui;
  const selected = multiSelectDrafts.get(item.ref) ?? new Set<string>();
  return Box({
    flexDirection: 'row',
    columnGap: 1,
    children: [
      ...choices.map(opt => {
        const isChecked = selected.has(opt.id);
        return Button({
          key: `toggle-${item.ref}-${opt.id}`,
          label: `${isChecked ? '[x] ' : '[ ] '}${opt.label ?? opt.id}`,
          variant: isChecked ? 'primary' : 'secondary',
          onPress: () => {
            toggleMultiSelectOption(item.ref, opt.id);
            state.lastError = null;
            $.ui.invalidate('ui.render');
          },
        });
      }),
      Button({
        key: `submit-multi-${item.ref}`,
        label: `Submit (${selected.size})`,
        variant: 'primary',
        onPress: () => {
          const picked = choices.map(o => o.id).filter(id => selected.has(id));
          stagePendingSubmission(
            $,
            item,
            { choices: picked, text: rulingDrafts.get(item.ref) ?? '' },
            picked.join(', ')
          );
        },
      }),
    ],
  });
}

function renderChoiceControls($: ModApi, ui: ModUiElements, item: AttentionQueueItem): unknown[] {
  const { Box, Text, Button, Input } = ui;
  if (!isAnswerableItem(item)) {
    return [Text({ dimColor: true, children: [`Kind: ${item.kind} (inspect in CLI/console)`] })];
  }
  const isMessageForm = item.kind === 'attention' && item.form === 'message';
  const isMultiSelectForm = item.kind === 'attention' && item.form === 'multi_select';
  const choices = isMessageForm ? [] : declaredChoicesForItem(item);

  const controls: unknown[] = choices.map(opt =>
    Text({ dimColor: true, children: [formatOptionDescription(opt)] })
  );

  controls.push(
    Input({
      key: `ruling-${item.ref}`,
      label: isMessageForm ? 'Reply' : 'Ruling note',
      placeholder: isMessageForm
        ? 'Required reply message'
        : 'Optional ruling text (required for other)',
      value: rulingDrafts.get(item.ref) ?? '',
      submitLabel: isMessageForm ? 'review reply' : 'save note',
      onInput: (value: string) => {
        rulingDrafts.set(item.ref, value);
        // An edited draft no longer matches the confirmation opened for the earlier text.
        if (
          pendingConfirm !== null &&
          pendingConfirm.ref === item.ref &&
          (pendingConfirm.submission.text ?? '') !== value.trim()
        ) {
          pendingConfirm = null;
          $.ui.invalidate('ui.render');
        }
      },
      onSubmit: (value: string) => {
        rulingDrafts.set(item.ref, value);
        if (isMessageForm) {
          stagePendingSubmission($, item, { text: value }, 'reply');
        } else {
          $.ui.invalidate('ui.render');
        }
      },
    })
  );

  if (pendingConfirm !== null && pendingConfirm.ref === item.ref) {
    controls.push(renderConfirmationRow($, ui, item, pendingConfirm));
    return controls;
  }
  if (isMessageForm) {
    controls.push(renderMessageSubmitRow($, ui, item));
    return controls;
  }
  if (isMultiSelectForm) {
    controls.push(renderMultiSelectRow($, ui, item, choices));
    return controls;
  }

  controls.push(
    Box({
      flexDirection: 'row',
      columnGap: 1,
      children: choices.map(opt =>
        Button({
          key: `choose-${item.ref}-${opt.id}`,
          label: opt.label ?? opt.id,
          variant: item.recommendation?.option === opt.id ? 'primary' : 'secondary',
          onPress: () => {
            const check = validateAnswerSubmission(item, {
              choice: opt.id,
              text: rulingDrafts.get(item.ref) ?? '',
            });
            if (!check.ok) {
              state.lastError = check.error;
              $.ui.invalidate('ui.render');
              return;
            }
            state.lastError = null;
            pendingConfirm = {
              ref: item.ref,
              submission: check.submission,
              displayLabel: opt.id,
            };
            $.ui.invalidate('ui.render');
          },
        })
      ),
    })
  );
  return controls;
}

function renderPaneBody($: ModApi, ui: ModUiElements): unknown {
  const { Box, Text, Button } = ui;
  const items = getSortedOpenItems(state);
  const children: unknown[] = [
    Box({
      flexDirection: 'row',
      columnGap: 2,
      children: [
        Text({ bold: true, children: [`Archon Attention (${items.length})`] }),
        Text({ dimColor: true, children: [state.connected ? 'live' : 'reconnecting'] }),
        Button({
          key: 'refresh-queue',
          label: 'Refresh',
          hotkey: 'r',
          plain: true,
          onPress: async () => {
            await refreshSnapshotOnly($);
          },
        }),
      ],
    }),
  ];
  if (state.degradedReason) {
    children.push(Text({ color: 'yellow', children: [`Degraded: ${state.degradedReason}`] }));
  }
  if (state.lastError) {
    children.push(Text({ color: 'red', children: [`Error: ${state.lastError}`] }));
  }
  if (statusNotice) {
    children.push(Text({ color: 'green', children: [statusNotice] }));
  }
  if (items.length === 0) {
    children.push(Text({ dimColor: true, children: ['No items waiting on attention.'] }));
    return Box({ flexDirection: 'column', gap: 1, children });
  }
  for (const item of items) {
    children.push(
      Box({
        key: `card-${item.ref}`,
        flexDirection: 'column',
        borderStyle: 'round',
        paddingX: 1,
        children: [...renderCardDetails(ui, item), ...renderChoiceControls($, ui, item)],
      })
    );
  }
  return Box({ flexDirection: 'column', gap: 1, children });
}

export function register(on: ModHookRegistrar): void {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND_NAME,
      description: 'Open the live Archon attention queue pane',
      immediate: true,
    });
    await $.tool.register({
      name: TOOL_NAME,
      description:
        'Answer an open Archon attention item after validating declared choices and required text. Provide ref (preferred) or run_id, choice (or choices array for multi_select), and ruling text.',
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          ref: {
            type: 'string',
            description: 'Opaque attention item ref (e.g. ask:... or <runId>:<occ>)',
          },
          run_id: { type: 'string', description: 'Workflow run ID holding the attention item' },
          choice: {
            type: 'string',
            description: 'Declared option id (or approve/reject for a gate)',
          },
          choices: {
            type: 'array',
            items: { type: 'string' },
            description: 'Declared option ids for multi_select items',
          },
          text: {
            type: 'string',
            description: 'Ruling text (required for message form, choice=other, or requiresText)',
          },
        },
      },
    });

    stopWatchLoop();
    const generation = watchGeneration;
    await applySnapshotSafely($);
    void runWatchConnection($, generation, 0);
    return next(e);
  });

  on('session.end', async (_$, e, next) => {
    stopWatchLoop();
    return next(e);
  });

  on('command.run', { command: COMMAND_NAME }, async $ => {
    await refreshSnapshotOnly($);
    const opened = await $.ui.open({
      id: PANE_ID,
      title: 'Archon Attention',
      focus: true,
      closeOnEscape: true,
    });
    if (!opened?.isPlaced) {
      return { text: formatPlainSummary(), isTextDisplayOnly: true };
    }
    return {};
  });

  // tool.run fires only after Claude Code has authorized the call; tool.call runs before its
  // permission prompt, so answering there would record a ruling the operator never approved.
  on('tool.run', { tool: FULL_TOOL_NAME }, async ($, e) => {
    const ref = typeof e.ref === 'string' ? e.ref.trim() : undefined;
    const runId = typeof e.run_id === 'string' ? e.run_id.trim() : undefined;
    const choice = typeof e.choice === 'string' ? e.choice : undefined;
    const choices = Array.isArray(e.choices)
      ? e.choices.filter((value): value is string => typeof value === 'string')
      : undefined;
    const text = typeof e.text === 'string' ? e.text : undefined;

    if (!ref && !runId) {
      return {
        result: JSON.stringify({
          ok: false,
          error: 'Either ref or run_id must be provided to answer_attention.',
        }),
      };
    }

    let lookup = findItemByRefOrRunId(state, ref, runId);
    if (lookup.kind === 'not_found') {
      await refreshSnapshotOnly($);
      lookup = findItemByRefOrRunId(state, ref, runId);
    }
    if (lookup.kind === 'not_found') {
      return {
        result: JSON.stringify({
          ok: false,
          error: `No open attention item matched ${ref ?? runId}.`,
        }),
      };
    }
    if (lookup.kind === 'ambiguous') {
      return {
        result: JSON.stringify({
          ok: false,
          error: `Multiple open attention items match run_id '${runId}': ${lookup.refs.join(', ')}. Provide an explicit ref instead.`,
          refs: lookup.refs,
        }),
      };
    }

    const item = lookup.item;
    const submissionInput = { choice, choices, text };
    const validation = validateAnswerSubmission(item, submissionInput);
    if (!validation.ok) {
      return {
        result: JSON.stringify({
          ok: false,
          ref: item.ref,
          error: validation.error,
        }),
      };
    }

    const answerResult = await submitAttentionAnswer($, item, submissionInput);
    if (answerResult.ok) {
      state.items.delete(item.ref);
      $.ui.invalidate('ui.render');
    }
    return { result: JSON.stringify(answerResult) };
  });

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e);
    const ui = $.ui.resolve(e);
    return renderPaneBody($, ui);
  });
}
