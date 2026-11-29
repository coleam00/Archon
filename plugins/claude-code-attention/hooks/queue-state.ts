export interface AttentionOption {
  id: string;
  label?: string;
  does?: string;
  value?: unknown;
  cost?: string;
  requiresText?: boolean;
}

export interface AttentionRecommendation {
  option: string;
  why: string;
  confidence?: 'low' | 'medium' | 'high';
}

export interface AttentionArtifactRef {
  type: 'archon_artifact';
  run_id: string;
  path: string;
}

export interface AttentionRunContext {
  artifactsDir: string | null;
  transcript: string | null;
  workingPath: string | null;
  branch: string | null;
}

export interface AttentionFanOutPosition {
  parentRunId: string;
  nodeId: string;
  index: number;
}

export interface AttentionRunInfo {
  id: string;
  workflow: string;
  parentRunId: string | null;
  fanOut?: AttentionFanOutPosition | null;
  node?: string;
  occurrence?: string;
  context: AttentionRunContext;
}

export type AttentionForm = 'message' | 'approval' | 'select' | 'multi_select';

export interface AttentionQueueItem {
  kind:
    | 'attention'
    | 'awaiting_response'
    | 'usage_limit'
    | 'unreadable'
    | 'owner_lost'
    | 'overdue_wait'
    | 'stopped'
    | 'refused_start'
    | 'preparation_lost'
    | 'unreadable_start';
  ref: string;
  project: { key: string; codebaseId: string | null; name: string } | null;
  item?: { id: string; projectKey: string; key: string; title?: string | null };
  priority: boolean;
  revision: number;
  labels: Record<string, string>;
  pausedAt: string | null;
  run?: AttentionRunInfo;
  askedIn?: { runId: string; workflow: string };
  message?: string;
  form?: AttentionForm;
  options?: AttentionOption[];
  other?: true;
  recommendation?: AttentionRecommendation;
  noRecommendation?: string;
  context?: string;
  artifacts?: AttentionArtifactRef[];
  summary?: string | null;
  deadline?: string;
  resetAt?: string;
  provider?: string;
  reason?: string;
  detail?: string;
  observedStatus?: string;
  waitingIn?: { runId: string; workflow: string };
  waits?: Array<{ event: string; about: string }>;
  stoppedIn?: { runId: string; workflow: string; outcome: string | null };
  checkout?: string | null;
}

export interface AttentionSnapshotResponse {
  ok: boolean;
  items?: AttentionQueueItem[];
  degraded?: Array<{ type: 'degraded'; reason: string; runId?: string }>;
  error?: string;
}

export interface AttentionStreamLine {
  type:
    | 'attention'
    | 'resolved'
    | 'unmatched'
    | 'terminal'
    | 'resumed'
    | 'notice'
    | 'owner_lost'
    | 'ready'
    | 'bookmark'
    | 'degraded'
    | 'error';
  cursor?: string;
  snapshot?: boolean;
  project?: { key: string; codebaseId: string | null; name: string } | null;
  workflow?: string | null;
  parentRunId?: string | null;
  item?: AttentionQueueItem;
  ref?: string;
  runId?: string;
  occurrence?: string | null;
  reason?: string | string[];
  error?: string;
  needs?: 'answer' | 'look' | 'nothing';
}

export type AnswerSubmission =
  | { kind: 'message'; text: string }
  | { kind: 'choice'; choice: string; text?: string }
  | { kind: 'choices'; choices: string[]; text?: string };

export type ChoiceValidationResult =
  | { ok: true; submission: AnswerSubmission }
  | { ok: false; error: string };

export type FindItemResult =
  | { kind: 'found'; item: AttentionQueueItem }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; refs: string[] };

export interface QueueState {
  items: Map<string, AttentionQueueItem>;
  pendingWatchSnapshot: Map<string, AttentionQueueItem> | null;
  watchReady: boolean;
  /** Increments each time a watch `ready` installs its staged open set. */
  watchEpoch: number;
  committedCursor: string | undefined;
  pendingCursor: string | undefined;
  connected: boolean;
  degradedReason: string | null;
  lastError: string | null;
}

export function createQueueState(): QueueState {
  return {
    items: new Map(),
    pendingWatchSnapshot: null,
    watchReady: false,
    watchEpoch: 0,
    committedCursor: undefined,
    pendingCursor: undefined,
    connected: false,
    degradedReason: null,
    lastError: null,
  };
}

/**
 * Prepare queue state for a new watch connection. Every connection, fresh or resumed from a
 * cursor, sends its current open set as `snapshot: true` lines before `ready`; those stage in
 * `pendingWatchSnapshot` and replace `state.items` atomically once `ready` arrives. A stream
 * that ends before `ready` drops the staged set and keeps the installed one, so an item that
 * closed before the watch read its open set is still removed at `ready`.
 */
export function beginWatchConnection(state: QueueState): void {
  state.watchReady = false;
  state.pendingWatchSnapshot = new Map();
}

export function endWatchConnection(state: QueueState): void {
  state.connected = false;
  state.pendingWatchSnapshot = null;
}

export function isAnswerableItem(item: AttentionQueueItem): boolean {
  return item.kind === 'attention' || item.kind === 'awaiting_response';
}

export function declaredChoicesForItem(item: AttentionQueueItem): AttentionOption[] {
  if (item.kind === 'awaiting_response') {
    return [
      { id: 'approve', label: 'Approve', does: 'Approve and resume the paused workflow gate.' },
      { id: 'reject', label: 'Reject', does: 'Reject the paused workflow gate.' },
    ];
  }
  const declared = Array.isArray(item.options) ? [...item.options] : [];
  if (item.other === true && !declared.some(opt => opt.id === 'other')) {
    declared.push({
      id: 'other',
      label: 'Other',
      does: 'None of these. Provide ruling text explaining what to do instead.',
      requiresText: true,
    });
  }
  return declared;
}

export interface AnswerSubmissionInput {
  choice?: string;
  choices?: readonly string[];
  text?: string;
}

function validateMessageSubmission(
  item: AttentionQueueItem,
  input: AnswerSubmissionInput,
  normalizedText: string | undefined
): { ok: true; submission: AnswerSubmission } | { ok: false; error: string } {
  const hasChoice = (input.choice ?? '').trim().length > 0 || (input.choices?.length ?? 0) > 0;
  if (hasChoice) {
    return {
      ok: false,
      error: `Item '${item.ref}' takes free-form ruling text rather than a choice id.`,
    };
  }
  if (normalizedText === undefined) {
    return { ok: false, error: `Item '${item.ref}' requires non-empty ruling text.` };
  }
  return { ok: true, submission: { kind: 'message', text: normalizedText } };
}

function normalizeSubmittedChoices(input: AnswerSubmissionInput): string[] {
  const raw: string[] = [...(input.choices ?? [])];
  if (input.choice !== undefined && input.choice.trim().length > 0) {
    raw.push(input.choice);
  }
  const cleaned = raw.map(value => value.trim()).filter(value => value.length > 0);
  return [...new Set(cleaned)];
}

function validateDeclaredSelection(
  ref: string,
  declared: readonly AttentionOption[],
  chosen: string,
  normalizedText: string | undefined
): string | undefined {
  const matched = declared.find(opt => opt.id === chosen);
  if (!matched) {
    const allowed = declared.map(opt => opt.id).join(', ');
    return `Choice '${chosen}' is not declared for '${ref}'. Allowed choices: ${allowed || '(none)'}.`;
  }
  if ((chosen === 'other' || matched.requiresText === true) && normalizedText === undefined) {
    return `Choice '${chosen}' on '${ref}' requires non-empty ruling text.`;
  }
  return undefined;
}

function validateChoicesList(
  item: AttentionQueueItem,
  distinctChoices: string[],
  normalizedText: string | undefined
): { ok: true; submission: AnswerSubmission } | { ok: false; error: string } {
  const declared = declaredChoicesForItem(item);
  for (const chosen of distinctChoices) {
    const err = validateDeclaredSelection(item.ref, declared, chosen, normalizedText);
    if (err !== undefined) {
      return { ok: false, error: err };
    }
  }
  const isMulti = item.kind === 'attention' && item.form === 'multi_select';
  if (!isMulti && distinctChoices.length > 1) {
    return {
      ok: false,
      error: `Item '${item.ref}' accepts a single choice, not multiple choices (${distinctChoices.join(', ')}).`,
    };
  }
  const textField = normalizedText === undefined ? {} : { text: normalizedText };
  return {
    ok: true,
    submission: isMulti
      ? { kind: 'choices', choices: distinctChoices, ...textField }
      : { kind: 'choice', choice: distinctChoices[0], ...textField },
  };
}

export function validateAnswerSubmission(
  item: AttentionQueueItem,
  input: AnswerSubmissionInput
): { ok: true; submission: AnswerSubmission } | { ok: false; error: string } {
  if (!isAnswerableItem(item)) {
    return {
      ok: false,
      error: `Item '${item.ref}' (kind '${item.kind}') does not accept an answer.`,
    };
  }
  const trimmedText = (input.text ?? '').trim();
  const normalizedText = trimmedText.length > 0 ? trimmedText : undefined;

  if (item.kind === 'attention' && item.form === 'message') {
    return validateMessageSubmission(item, input, normalizedText);
  }
  const distinctChoices = normalizeSubmittedChoices(input);
  if (distinctChoices.length === 0) {
    return { ok: false, error: 'At least one non-empty choice is required.' };
  }
  return validateChoicesList(item, distinctChoices, normalizedText);
}

export function validateAnswerChoice(
  item: AttentionQueueItem,
  choice: string,
  text?: string
): { ok: boolean; error?: string } {
  const result = validateAnswerSubmission(
    item,
    item.kind === 'attention' && item.form === 'message' ? { text } : { choice, text }
  );
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export function parseSnapshotJson(stdout: string): AttentionSnapshotResponse {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Empty response from archon workflow attention' };
  }
  try {
    const parsed = JSON.parse(trimmed) as AttentionSnapshotResponse;
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean') {
      return { ok: false, error: 'Unexpected JSON shape from archon workflow attention' };
    }
    return parsed;
  } catch (error) {
    return {
      ok: false,
      error: `Failed to parse snapshot JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function applySnapshot(state: QueueState, snapshot: AttentionSnapshotResponse): void {
  if (!snapshot.ok) {
    state.lastError = snapshot.error ?? 'Failed to load attention snapshot';
    return;
  }
  state.items.clear();
  for (const item of snapshot.items ?? []) {
    if (item && typeof item.ref === 'string') {
      state.items.set(item.ref, item);
    }
  }
  state.degradedReason =
    snapshot.degraded && snapshot.degraded.length > 0
      ? snapshot.degraded.map(d => d.reason).join(', ')
      : null;
  state.lastError = null;
}

/**
 * Apply a list read only if no watch `ready` installed a newer open set while the read was in
 * flight. A list read that started before `ready` can still contain an item that `ready` has
 * since removed; refreshing from it would resurrect the closed item. The caller captures the
 * epoch before the read and replays any buffered stream lines itself when this returns true.
 */
export function applySnapshotIfCurrent(
  state: QueueState,
  snapshot: AttentionSnapshotResponse,
  epochAtReadStart: number
): boolean {
  if (state.watchEpoch !== epochAtReadStart) return false;
  applySnapshot(state, snapshot);
  return true;
}

export function splitJsonLines(
  buffer: string,
  chunk: string
): { lines: string[]; remainder: string } {
  const combined = buffer + chunk;
  const parts = combined.split('\n');
  const remainder = parts.pop() ?? '';
  const lines = parts.map(line => line.trim()).filter(line => line.length > 0);
  return { lines, remainder };
}

/**
 * Replay stream lines buffered while a list read was in flight. A watch that ended before
 * `ready` dropped its staged open set, so its buffered snapshot lines must not install items
 * the fresh list omitted.
 */
export function replayBufferedStreamLines(
  state: QueueState,
  lines: readonly AttentionStreamLine[]
): void {
  for (const line of lines) {
    if (line.snapshot === true && state.pendingWatchSnapshot === null) continue;
    applyStreamLine(state, line);
  }
}

export function parseStreamLine(rawLine: string): AttentionStreamLine | null {
  try {
    const parsed = JSON.parse(rawLine) as AttentionStreamLine;
    if (typeof parsed !== 'object' || parsed === null || typeof parsed.type !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function advancePendingCursor(state: QueueState, cursor: string | undefined): void {
  if (!cursor) return;
  if (state.pendingCursor !== undefined && state.pendingCursor !== cursor) {
    state.committedCursor = state.pendingCursor;
  }
  state.pendingCursor = cursor;
}

function applyStreamError(
  state: QueueState,
  errorText: string | undefined
): { cursorInvalid: boolean; changed: boolean } {
  const cursorInvalid = errorText === 'cursor_invalid';
  if (cursorInvalid) {
    state.committedCursor = undefined;
    state.pendingCursor = undefined;
  }
  state.lastError = errorText ?? 'stream_error';
  return { cursorInvalid, changed: true };
}

function applyStreamHeartbeat(
  state: QueueState,
  line: AttentionStreamLine
): { cursorInvalid: boolean; changed: boolean } {
  if (line.cursor) {
    state.committedCursor = line.cursor;
    state.pendingCursor = undefined;
  }
  if (line.type === 'ready') {
    if (state.pendingWatchSnapshot !== null) {
      state.items = state.pendingWatchSnapshot;
      state.pendingWatchSnapshot = null;
    }
    state.watchEpoch += 1;
    state.watchReady = true;
    state.connected = true;
    state.lastError = null;
  }
  return { cursorInvalid: false, changed: line.type === 'ready' };
}

export function applyStreamLine(
  state: QueueState,
  line: AttentionStreamLine
): { cursorInvalid: boolean; changed: boolean } {
  if (line.type === 'error') return applyStreamError(state, line.error);
  if (line.type === 'degraded') {
    const reason = Array.isArray(line.reason) ? line.reason.join(', ') : line.reason;
    state.degradedReason = reason ?? 'run_unreadable';
    return { cursorInvalid: false, changed: true };
  }
  if (line.type === 'ready' || line.type === 'bookmark') {
    return applyStreamHeartbeat(state, line);
  }
  advancePendingCursor(state, line.cursor);
  if (line.type === 'attention' && line.item && typeof line.item.ref === 'string')
    return applyAttentionLine(state, line);
  if ((line.type === 'resolved' || line.type === 'unmatched') && typeof line.ref === 'string')
    return removeStreamItem(state, line.ref);
  return { cursorInvalid: false, changed: false };
}

function applyAttentionLine(
  state: QueueState,
  line: Extract<AttentionStreamLine, { type: 'attention' }>
): { cursorInvalid: boolean; changed: boolean } {
  if (line.item === undefined) return { cursorInvalid: false, changed: false };
  if (line.snapshot === true && state.pendingWatchSnapshot !== null) {
    state.pendingWatchSnapshot.set(line.item.ref, line.item);
    return { cursorInvalid: false, changed: false };
  }
  state.items.set(line.item.ref, line.item);
  return { cursorInvalid: false, changed: true };
}

function removeStreamItem(
  state: QueueState,
  ref: string
): { cursorInvalid: boolean; changed: boolean } {
  const deletedStaged = state.pendingWatchSnapshot?.delete(ref) ?? false;
  const deletedLive = state.items.delete(ref);
  return { cursorInvalid: false, changed: deletedLive || deletedStaged };
}

export function findItemByRefOrRunId(
  state: QueueState,
  ref?: string,
  runId?: string
): FindItemResult {
  const trimmedRef = ref?.trim();
  if (trimmedRef) {
    const exact = state.items.get(trimmedRef);
    return exact ? { kind: 'found', item: exact } : { kind: 'not_found' };
  }
  const trimmedRunId = runId?.trim();
  if (trimmedRunId) {
    const matches = [...state.items.values()].filter(
      item => item.run?.id === trimmedRunId || item.askedIn?.runId === trimmedRunId
    );
    if (matches.length === 1 && matches[0]) {
      return { kind: 'found', item: matches[0] };
    }
    if (matches.length > 1) {
      return { kind: 'ambiguous', refs: matches.map(match => match.ref) };
    }
  }
  return { kind: 'not_found' };
}

export function getSortedOpenItems(state: QueueState): AttentionQueueItem[] {
  return [...state.items.values()].sort((a, b) => {
    const aPri = a.priority ? 0 : 1;
    const bPri = b.priority ? 0 : 1;
    if (aPri !== bPri) return aPri - bPri;
    const aTime = a.pausedAt ?? '';
    const bTime = b.pausedAt ?? '';
    return aTime.localeCompare(bTime);
  });
}

export function nextBackoffMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  const safeAttempt = Math.max(0, Math.min(attempt, 10));
  return Math.min(maxMs, baseMs * 2 ** safeAttempt);
}
