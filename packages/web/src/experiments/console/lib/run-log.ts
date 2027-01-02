/**
 * The run log's model: one section per node, each holding the agent's turns in the order
 * the engine emitted them, with every turn's tool calls and hooks under it.
 *
 * Order inside a node comes from the node's provider events, one `(attemptId, seq)`
 * sequence per step. Workflow events and unmarked conversation messages are cards between
 * the sections, placed by time; only a run recorded before the engine marked its relays
 * shows its agent messages in a node's section, side by side with its calls (see
 * `sectionsAndMessages`). Node status comes only from the engine's node
 * states, through `foldNodeRuns`.
 */
import type { InlineToolCall, Message } from '../primitives/message';
import { isSystemCategory } from '../primitives/message';
import { foldNodeRuns, slotWaitText } from '../primitives/event';
import type {
  ArtifactEvent,
  LoopRound,
  NodeRun,
  RoundPath,
  RunEvent,
  RunNodeState,
  SystemEvent,
  TextEvent,
} from '../primitives/event';
import {
  stepHasText,
  type ProviderEvent,
  type ProviderEventRecord,
  type RunProviderEvents,
} from './provider-events';
import { toUtcMs } from './format';
import { nodeLook, type NodeLook } from './node-look';
import { narrowToRound } from './run-log-round';
import type { SubRun } from '../skills/runs';
import { stripWorktreeCd, type KnownPath } from './run-paths';

interface PairedToolCall {
  record: ProviderEventRecord;
  id: string;
  timestamp: string;
  /** The node that made the call: the record's `stepName`. */
  nodeId: string;
  call: InlineToolCall;
}

/**
 * One entry per `tool_call`, in emission order, completed by the `tool_call_update`
 * with the same `toolCallId` in the same attempt. Concurrent calls of one tool pair
 * correctly because the id, not the name or the order, joins them. A call with no
 * update yet is still running.
 */
export function pairProviderToolCalls(providerEvents: RunProviderEvents): PairedToolCall[] {
  const paired: PairedToolCall[] = [];
  for (const [stepName, records] of providerEvents) {
    const byId = new Map<string, PairedToolCall>();
    for (const record of records) {
      const { event } = record;
      const key = JSON.stringify([record.attemptId, 'toolCallId' in event ? event.toolCallId : '']);
      if (event.type === 'tool_call') {
        const entry = openedToolCall(record, event, stepName, key);
        byId.set(key, entry);
        paired.push(entry);
      } else if (event.type === 'tool_call_update') {
        const entry = byId.get(key);
        if (entry !== undefined) entry.call = completedToolCall(entry, record, event);
        else if (event.refused === true) {
          // A refusal the turn never started: the provider declined a command after its
          // result, so this update is the only record. The row keeps what the provider
          // reported and no start, so it has no name, no input and no duration.
          const refused = refusedToolCall(record, event, stepName, key);
          byId.set(key, refused);
          paired.push(refused);
        }
      }
    }
  }
  return paired;
}

function openedToolCall(
  record: ProviderEventRecord,
  event: Extract<ProviderEvent, { type: 'tool_call' }>,
  stepName: string,
  key: string
): PairedToolCall {
  return {
    record,
    id: `${stepName}:${key}`,
    timestamp: record.observedAt,
    nodeId: stepName,
    call: {
      name: event.name,
      ...(event.title ? { title: event.title } : {}),
      input: event.rawInput === undefined ? {} : event.rawInput,
    },
  };
}

function completedToolCall(
  entry: PairedToolCall,
  record: ProviderEventRecord,
  event: Extract<ProviderEvent, { type: 'tool_call_update' }>
): InlineToolCall {
  return {
    ...entry.call,
    status: event.status,
    ...(event.refused === true ? { refused: true } : {}),
    ...(event.output !== undefined ? { output: event.output } : {}),
    ...(event.outputTruncated === true ? { outputTruncated: true } : {}),
    ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    // A translated legacy row's time is its row's `created_at`, 1 s apart on
    // SQLite, so it cannot time a call.
    ...(record.attemptId !== null
      ? { durationMs: toUtcMs(record.observedAt) - toUtcMs(entry.timestamp) }
      : {}),
  };
}

/** A refusal recorded without a start: what the provider reported, and nothing invented. */
function refusedToolCall(
  record: ProviderEventRecord,
  event: Extract<ProviderEvent, { type: 'tool_call_update' }>,
  stepName: string,
  key: string
): PairedToolCall {
  return {
    record,
    id: `${stepName}:${key}`,
    timestamp: record.observedAt,
    nodeId: stepName,
    call: {
      input: undefined,
      status: event.status,
      ...(event.refused === true ? { refused: true } : {}),
      ...(event.output !== undefined ? { output: event.output } : {}),
      ...(event.outputTruncated === true ? { outputTruncated: true } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
    },
  };
}

/**
 * The tool calls a run view shows. Provider events record every provider's calls with
 * their node; message-inline calls (`message.metadata.toolCalls`) carry no node and are
 * shown only for a run that recorded no tool events, so no call is shown twice.
 */
export function runToolCalls(
  messages: readonly Message[],
  providerEvents: RunProviderEvents
): { fromProviderEvents: PairedToolCall[]; showInline: boolean; count: number } {
  const fromProviderEvents = pairProviderToolCalls(providerEvents);
  const showInline = fromProviderEvents.length === 0;
  return {
    fromProviderEvents,
    showInline,
    count: showInline ? inlineCallCount(messages) : fromProviderEvents.length,
  };
}

function inlineCallCount(messages: readonly Message[]): number {
  return messages.reduce((acc, m) => acc + m.toolCalls.length, 0);
}

/** What a turn did, in the order it did it. */
export type TurnItem =
  | { kind: 'tool'; key: string; call: InlineToolCall; timestamp: string }
  | {
      kind: 'hook';
      key: string;
      event: Extract<ProviderEvent, { type: 'hook' }>;
      timestamp: string;
    };

/** One agent turn: the text it said (when shown) and the calls that followed it. */
export interface Turn {
  key: string;
  text: string | null;
  timestamp: string;
  items: TurnItem[];
}

/**
 * A step's turns, from its records in held order. A text block opens a turn unless the
 * open turn has no calls yet, in which case it joins that turn's text; a call or hook
 * belongs to the open turn. A new attempt always opens a turn. `finished` marks a call
 * with no recorded outcome as such, not as still running.
 */
export function nodeTurns(
  stepName: string,
  records: readonly ProviderEventRecord[],
  finished: boolean
): Turn[] {
  const paired = new Map(
    pairProviderToolCalls(new Map([[stepName, records]])).map(p => [p.record, p])
  );
  const turns: TurnsInProgress = { stepName, turns: [], open: undefined };
  for (const record of records) {
    const { event } = record;
    if (event.type === 'agent_message_chunk') {
      addText(turns, record, event);
      continue;
    }
    const item = turnItem(stepName, record, paired, finished);
    if (item !== null)
      (continuedTurn(turns, record) ?? openTurn(turns, record, null)).items.push(item);
  }
  return turns.turns;
}

interface TurnsInProgress {
  stepName: string;
  turns: Turn[];
  open: { turn: Turn; attemptId: string | null } | undefined;
}

function openTurn(turns: TurnsInProgress, record: ProviderEventRecord, text: string | null): Turn {
  const turn: Turn = {
    key: `${turns.stepName}:${JSON.stringify([record.attemptId, record.seq])}`,
    text,
    timestamp: record.observedAt,
    items: [],
  };
  turns.turns.push(turn);
  turns.open = { turn, attemptId: record.attemptId };
  return turn;
}

/** The turn a record continues: the open one, unless the record starts a new attempt. */
function continuedTurn(turns: TurnsInProgress, record: ProviderEventRecord): Turn | undefined {
  return turns.open?.attemptId === record.attemptId ? turns.open.turn : undefined;
}

function addText(
  turns: TurnsInProgress,
  record: ProviderEventRecord,
  event: Extract<ProviderEvent, { type: 'agent_message_chunk' }>
): void {
  const open = continuedTurn(turns, record);
  if (open === undefined || open.items.length > 0) openTurn(turns, record, event.text);
  else if (open.text === null) open.text = event.text;
  else open.text += event.continuesPreviousBlock === true ? event.text : `\n\n${event.text}`;
}

/** The call or hook a record adds to its turn; null for a record that adds none. */
function turnItem(
  stepName: string,
  record: ProviderEventRecord,
  paired: ReadonlyMap<ProviderEventRecord, PairedToolCall>,
  finished: boolean
): TurnItem | null {
  const { event } = record;
  if (event.type === 'hook') {
    return {
      kind: 'hook',
      key: `ph:${JSON.stringify([stepName, record.attemptId, record.seq])}`,
      event,
      timestamp: record.observedAt,
    };
  }
  const tool =
    event.type === 'tool_call' || (event.type === 'tool_call_update' && event.refused === true)
      ? paired.get(record)
      : undefined;
  if (tool === undefined) return null;
  const call =
    finished && tool.call.status === undefined
      ? { ...tool.call, outcomeUnrecorded: true as const }
      : tool.call;
  return { kind: 'tool', key: `pt:${tool.id}`, call, timestamp: tool.timestamp };
}

export const LOG_FILTERS = ['all', 'said', 'tools'] as const;
export type LogFilter = (typeof LOG_FILTERS)[number];

export interface LogSection {
  kind: 'section';
  key: string;
  stepName: string;
  /** The engine's node; null for a step that recorded events under no node of that id. */
  node: NodeRun | null;
  /** How the node reads (`nodeLook`); null when `node` is. */
  look: NodeLook | null;
  turns: Turn[];
  toolCallCount: number;
  /** A call of this node starts with `cd <worktree> && `. */
  inWorktree: boolean;
  /** The runs this step started. */
  subRuns: SubRun[];
  at: number;
}

export interface SystemRow {
  label: string;
  detail: string;
  timestamp: string;
}

export type LogEntry =
  | LogSection
  | { kind: 'fold'; key: string; sections: LogSection[] }
  /** A node-blind conversation message, with its inline calls when the run recorded no tool events. */
  | { kind: 'message'; key: string; at: number; message: Message; items: TurnItem[] }
  /** The calls stored on a node-blind message that has no text and no error. */
  | { kind: 'calls'; key: string; at: number; items: TurnItem[] }
  | { kind: 'text'; key: string; at: number; event: TextEvent }
  | { kind: 'artifact'; key: string; at: number; event: ArtifactEvent }
  | { kind: 'system'; key: string; at: number; event: SystemEvent }
  | { kind: 'system_row'; key: string; at: number; row: SystemRow };

export interface RunLog {
  entries: LogEntry[];
  /** Agent text the log draws: turns with text and message cards, before any filter. */
  messageCount: number;
  toolCallCount: number;
  /**
   * The sub-runs no section shows, so none is left out; empty while one node or round is selected. Null
   * when the run's sub-runs could not be read.
   */
  otherSubRuns: SubRun[] | null;
}

export interface RunLogInput {
  messages: readonly Message[];
  events: RunEvent[];
  /** The engine's node states (`run.nodes`); the only source of node status. */
  nodes: readonly RunNodeState[];
  /** Every round of every loop (`run.loop_rounds`), which `round` is one of. */
  loopRounds: readonly LoopRound[];
  /** null shows the whole run; otherwise one round of a loop, with the rounds inside it. */
  round: RoundPath | null;
  /** Every run this one started directly; null when they could not be read. */
  subRuns: readonly SubRun[] | null;
  providerEvents: RunProviderEvents;
  knownPaths: readonly KnownPath[];
  /** null shows every node; otherwise one node's section, its events, and what names no node in its window. */
  selectedNodeId: string | null;
  filter: LogFilter;
  showSystem: boolean;
  /** The node a paused run waits at. */
  waitingNodeId: string | null;
  /** The run has ended. */
  ended: boolean;
}

/** A node with nothing worth a section of its own: no sub-runs, and skipped or done in under 5 s. */
export const TRIVIAL_NODE_MS = 5000;

function isTrivial(section: LogSection): boolean {
  const node = section.node;
  if (node === null || section.subRuns.length > 0) return false;
  if (node.status === 'skipped') return true;
  return (
    node.status === 'completed' && node.durationMs !== null && node.durationMs < TRIVIAL_NODE_MS
  );
}

function isEmpty(m: Message): boolean {
  return m.content.trim().length === 0 && m.toolCalls.length === 0 && m.error === null;
}

/** The engine marked this message: a relay of node text, or one of its other sends. */
function isEngineMarked(m: Message): boolean {
  return m.nodeText !== null || m.engineNotice;
}

/** Agent text with neither engine mark: what an older engine's relay looks like. */
function couldBeUnmarkedRelay(m: Message): boolean {
  return (
    m.role === 'assistant' &&
    !isEngineMarked(m) &&
    !isSystemCategory(m.category) &&
    m.content.trim().length > 0
  );
}

function section(
  stepName: string,
  node: NodeRun | null,
  turns: Turn[],
  at: number,
  input: RunLogInput
): LogSection {
  let toolCallCount = 0;
  let inWorktree = false;
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind !== 'tool') continue;
      toolCallCount += 1;
      const { input: callInput } = item.call;
      if (
        !inWorktree &&
        typeof callInput === 'object' &&
        callInput !== null &&
        !Array.isArray(callInput) &&
        typeof callInput.command === 'string'
      ) {
        inWorktree = stripWorktreeCd(callInput.command, input.knownPaths).stripped;
      }
    }
  }
  return {
    kind: 'section',
    key: `n:${stepName}`,
    stepName,
    node,
    look:
      node === null
        ? null
        : nodeLook(node.status, {
            waiting: node.nodeId === input.waitingNodeId && node.status === 'running',
            ended: input.ended,
          }),
    turns,
    toolCallCount,
    inWorktree,
    subRuns: input.subRuns?.filter(subRun => subRun.nodeId === stepName) ?? [],
    at,
  };
}

function systemRow(m: Message, at: number): LogEntry {
  // Framework chatter is a compact row behind System; a dispatch names its workflow.
  return {
    kind: 'system_row',
    key: m.dispatch !== null ? `sm:dispatch:${m.id}` : `sm:${m.id}`,
    at,
    row:
      m.dispatch !== null
        ? { label: 'Workflow dispatch', detail: m.dispatch.workflowName, timestamp: m.timestamp }
        : {
            label: m.category ?? 'System',
            detail: m.content.split('\n')[0]?.slice(0, 160) ?? '',
            timestamp: m.timestamp,
          },
  };
}

function runEventEntries(events: RunEvent[]): LogEntry[] {
  const entries: LogEntry[] = [];
  for (const e of events) {
    const at = toUtcMs(e.timestamp);
    if (e.kind === 'artifact') entries.push({ kind: 'artifact', key: `a:${e.id}`, at, event: e });
    else if (e.kind === 'text') entries.push({ kind: 'text', key: `text:${e.id}`, at, event: e });
    else if (e.kind === 'slot_wait') {
      const { id, runId, timestamp, nodeId } = e;
      const event: TextEvent = {
        id,
        runId,
        timestamp,
        nodeId,
        kind: 'text',
        content: slotWaitText(e),
      };
      entries.push({ kind: 'text', key: `text:${e.id}`, at, event });
    } else if (e.kind === 'system') {
      entries.push({ kind: 'system', key: `s:${e.id}`, at, event: e });
    }
  }
  return entries;
}

/**
 * Where agent text comes from. The engine stamps every message it sends: a relay carries
 * `nodeText`, every other send `engineNotice`. A run with either mark draws text from its
 * provider events and leaves the marked relays out; a relay whose step recorded no text is
 * shown in its place, so no text is lost. A run whose conversation holds nothing that could
 * be an unmarked relay draws its events too, as a run with no conversation does: there is
 * no copy to draw twice. Otherwise the run is an older engine's, which relayed its text
 * unmarked: its turns draw no text from events, since drawing both would show its text
 * twice.
 */
function drawsProviderText(messages: readonly Message[]): boolean {
  return messages.some(isEngineMarked) || !messages.some(couldBeUnmarkedRelay);
}

/**
 * An older run's agent messages and calls show side by side in recorded order, with no call
 * nested under a message: a message's time is when it was stored, after the calls it made
 * finished, so time cannot tell which message a call served.
 */
function sectionsAndMessages(
  input: RunLogInput,
  nodeRuns: readonly NodeRun[],
  showInline: boolean,
  providerText: boolean
): { sections: LogSection[]; messages: LogEntry[] } {
  const { messageTurns, messages } = placeMessages(input, nodeRuns, showInline, providerText);
  const turnsOf = (step: string, finished: boolean): Turn[] => {
    const turns = nodeTurns(step, input.providerEvents.get(step) ?? [], finished);
    const said = messageTurns.get(step) ?? [];
    return providerText ? [...said, ...turns] : sideBySide(turns, said);
  };
  const sections = nodeRuns.map(node =>
    section(
      node.nodeId,
      node,
      turnsOf(node.nodeId, node.status !== 'running'),
      toUtcMs(node.startedAt),
      input
    )
  );
  const known = new Set(nodeRuns.map(r => r.nodeId));
  for (const [step, records] of input.providerEvents) {
    if (known.has(step)) continue;
    const turns = turnsOf(step, false);
    if (turns.length === 0) continue;
    const first = records[0]?.observedAt ?? turns[0]?.timestamp ?? '';
    sections.push(section(step, null, turns, toUtcMs(first), input));
  }
  return { sections, messages };
}

/**
 * Each conversation message, as a turn of the step it belongs to or as an entry of its own.
 * In a run that draws provider text, a marked relay belongs to its step, and is left out
 * when that step recorded text of its own. In an older run, an agent message belongs to
 * the node whose window holds it (`nodeAt`). A record of only stored calls goes to its node
 * by that window in either run: it carries no mark, and a run whose conversation holds no
 * prose at all reads as one that draws provider text.
 */
function placeMessages(
  input: RunLogInput,
  nodeRuns: readonly NodeRun[],
  showInline: boolean,
  providerText: boolean
): { messageTurns: Map<string, Turn[]>; messages: LogEntry[] } {
  const steps = new Set([...nodeRuns.map(r => r.nodeId), ...input.providerEvents.keys()]);
  const messageTurns = new Map<string, Turn[]>();
  const messages: LogEntry[] = [];
  for (const m of input.messages) {
    const step = providerText
      ? (relayStep(m, steps) ?? callsOnlyStep(m, nodeRuns))
      : olderRelayStep(m, nodeRuns);
    // A relay's text is left out when its step recorded text; stored calls never are.
    const drawnFromEvents = providerText && hasProse(m);
    if (step === undefined) {
      messages.push(...messageEntry(m, showInline));
    } else if (!isEmpty(m) && !(drawnFromEvents && stepHasText(input.providerEvents, step))) {
      const turns = (
        providerText ? [messageTurn(m, showInline)] : olderMessageTurns(m, showInline)
      ).filter(t => t.text !== null || t.items.length > 0);
      messageTurns.set(step, [...(messageTurns.get(step) ?? []), ...turns]);
    }
  }
  return { messageTurns, messages };
}

function relayStep(m: Message, steps: ReadonlySet<string>): string | undefined {
  return m.nodeText !== null && steps.has(m.nodeText.stepName) ? m.nodeText.stepName : undefined;
}

/**
 * An older run's agent message, or a record of only the calls the agent made, belongs to
 * its node by time; one with an error stays a card.
 */
function olderRelayStep(m: Message, nodeRuns: readonly NodeRun[]): string | undefined {
  if (!couldBeUnmarkedRelay(m) || m.error !== null) return callsOnlyStep(m, nodeRuns);
  return nodeAt(nodeRuns, toUtcMs(m.timestamp))?.nodeId;
}

/** The node whose window holds a record of only stored calls. */
function callsOnlyStep(m: Message, nodeRuns: readonly NodeRun[]): string | undefined {
  if (!isStoredCallsOnly(m) || m.error !== null) return undefined;
  return nodeAt(nodeRuns, toUtcMs(m.timestamp))?.nodeId;
}

/** An unmarked agent record with calls and no text: web persistence opened it with a call. */
function isStoredCallsOnly(m: Message): boolean {
  return (
    m.role === 'assistant' &&
    !isEngineMarked(m) &&
    !isSystemCategory(m.category) &&
    !hasProse(m) &&
    m.toolCalls.length > 0
  );
}

/** A message's inline calls, drawn only for a run that recorded no tool events. */
function inlineItems(m: Message, showInline: boolean): TurnItem[] {
  if (!showInline) return [];
  return m.toolCalls.map((call, idx) => ({
    kind: 'tool',
    key: `t:${m.id}:${idx.toString()}`,
    call,
    timestamp: m.timestamp,
  }));
}

/** The message has something of its own to show beside any calls stored on it. */
function hasProse(m: Message): boolean {
  return m.content.trim().length > 0;
}

function messageTurn(m: Message, showInline: boolean): Turn {
  return {
    key: `m:${m.id}`,
    text: hasProse(m) ? m.content : null,
    timestamp: m.timestamp,
    items: inlineItems(m, showInline),
  };
}

/**
 * An older run's message, with the calls stored on it beside it and not under it, as
 * `sideBySide` places calls from provider events: they were stored with the message, after
 * they ran, so they come first as a turn with no text.
 */
function olderMessageTurns(m: Message, showInline: boolean): Turn[] {
  const items = inlineItems(m, showInline);
  const calls: Turn[] =
    items.length > 0 ? [{ key: `calls:m:${m.id}`, text: null, timestamp: m.timestamp, items }] : [];
  if (!hasProse(m)) return calls;
  return [...calls, { key: `m:${m.id}`, text: m.content, timestamp: m.timestamp, items: [] }];
}

/**
 * A node-blind message: a system row, a card with the calls stored on it, or those calls
 * alone when it has no text and no error. Web persistence can open a segment with a tool
 * call before any text, so a stored record can be calls only; it draws no empty card and
 * is not a message.
 */
function messageEntry(m: Message, showInline: boolean): LogEntry[] {
  const at = toUtcMs(m.timestamp);
  if (isSystemCategory(m.category)) return [systemRow(m, at)];
  const items = inlineItems(m, showInline);
  if (hasProse(m) || m.error !== null) {
    return [{ kind: 'message', key: `m:${m.id}`, at, message: m, items }];
  }
  // Its calls come from provider events, or there are none: nothing to draw.
  if (items.length === 0) return [];
  return [{ kind: 'calls', key: `calls:m:${m.id}`, at, items }];
}

/**
 * An older run's section: its calls and its messages side by side in recorded order, as the
 * log showed them before the engine marked its relays. A message is its own turn with no
 * calls under it; the calls between two messages share one turn with no text. A message
 * stamped at the same instant as a call follows it, since it was stored after its calls.
 */
function sideBySide(turns: readonly Turn[], said: readonly Turn[]): Turn[] {
  const messages = [...said].sort((a, b) => toUtcMs(a.timestamp) - toUtcMs(b.timestamp));
  const shown: Turn[] = [];
  let next = 0;
  for (const item of turns.flatMap(turn => turn.items)) {
    const at = toUtcMs(item.timestamp);
    while (next < messages.length && toUtcMs(messages[next].timestamp) < at) {
      shown.push(messages[next]);
      next += 1;
    }
    const last = shown.at(-1);
    if (last !== undefined && last.text === null) last.items.push(item);
    else
      shown.push({
        key: `calls:${item.key}`,
        text: null,
        timestamp: item.timestamp,
        items: [item],
      });
  }
  return [...shown, ...messages.slice(next)];
}

/** A node's slice of the run, `[startedAt, nextNode.startedAt)`: what the node filter shows. */
function nodeWindow(nodeRuns: readonly NodeRun[], idx: number): { start: number; end: number } {
  const next = nodeRuns[idx + 1];
  return {
    start: toUtcMs(nodeRuns[idx].startedAt),
    end: next !== undefined ? toUtcMs(next.startedAt) : Infinity,
  };
}

/**
 * The node whose window holds `at`: the last node that ran and started before it. A message
 * stamped at the instant one node ended and the next started (stored times have whole
 * seconds) is the ended node's closing message, not the next node's first; a skipped node
 * said nothing, so a message after it stays with the node before.
 */
function nodeAt(nodeRuns: readonly NodeRun[], at: number): NodeRun | undefined {
  let owner: NodeRun | undefined;
  for (const node of nodeRuns) {
    if (toUtcMs(node.startedAt) >= at) break;
    if (node.status !== 'skipped') owner = node;
  }
  return owner;
}

/** Consecutive trivial sections, two or more, become one fold. */
function foldTrivial(entries: LogEntry[]): LogEntry[] {
  const out: LogEntry[] = [];
  let run: LogSection[] = [];
  const flush = (): void => {
    if (run.length >= 2) out.push({ kind: 'fold', key: `fold:${run[0].key}`, sections: run });
    else out.push(...run);
    run = [];
  };
  for (const entry of entries) {
    if (entry.kind === 'section' && isTrivial(entry)) {
      run.push(entry);
      continue;
    }
    flush();
    out.push(entry);
  }
  flush();
  return out;
}

function otherSubRuns(
  { subRuns, selectedNodeId, round }: RunLogInput,
  sections: readonly LogSection[]
): SubRun[] | null {
  if (subRuns === null) return null;
  // The engine refuses a `workflow:` step in a loop, so no round started one.
  if (selectedNodeId !== null || round !== null) return [];
  const steps = new Set(sections.map(({ stepName }) => stepName));
  return subRuns.filter(({ nodeId }) => nodeId === null || !steps.has(nodeId));
}

export function buildRunLog(run: RunLogInput): RunLog {
  // Where text and calls are drawn from is decided by the whole run: one quiet round says nothing
  // about it, and would draw them a second time.
  const { showInline } = runToolCalls(run.messages, run.providerEvents);
  const providerText = drawsProviderText(run.messages);
  const input = run.round === null ? run : narrowToRound(run, run.round);
  const nodeRuns = foldNodeRuns(input.events, input.nodes);
  const { sections, messages } = sectionsAndMessages(input, nodeRuns, showInline, providerText);

  // Sections first, so a card at the same instant as a node's start follows its section.
  const all: LogEntry[] = [...sections, ...messages, ...runEventEntries(input.events)];
  all.sort((a, b) => entryAt(a) - entryAt(b));

  const messageCount =
    sections.reduce((acc, s) => acc + s.turns.filter(t => t.text !== null).length, 0) +
    messages.filter(e => e.kind === 'message').length;

  // The selected node's slice `[startedAt, nextNode.startedAt)`, for the entries that
  // name no node.
  const selected = nodeRuns.findIndex(r => r.nodeId === input.selectedNodeId);
  const window = selected !== -1 ? nodeWindow(nodeRuns, selected) : null;

  const visible = all.flatMap((e): LogEntry[] => {
    if ((e.kind === 'system' || e.kind === 'system_row') && !input.showSystem) return [];
    if (input.selectedNodeId !== null) {
      const step = stepOf(e);
      const inNode =
        step !== null
          ? step === input.selectedNodeId
          : window !== null && entryAt(e) >= window.start && entryAt(e) < window.end;
      if (!inNode) return [];
    }
    if (input.filter === 'tools') {
      if (e.kind === 'message' && e.items.length === 0) return [];
      if (e.kind === 'section') return [{ ...e, turns: e.turns.filter(t => t.items.length > 0) }];
    }
    return [e];
  });

  const whole = input.selectedNodeId === null && input.round === null;
  return {
    entries: whole ? foldTrivial(visible) : visible,
    messageCount,
    toolCallCount: showInline
      ? inlineCallCount(input.messages)
      : pairProviderToolCalls(input.providerEvents).length,
    otherSubRuns: otherSubRuns(input, sections),
  };
}

/** The step an entry names; null for one that names none, which the node filter places by time. */
function stepOf(e: LogEntry): string | null {
  if (e.kind === 'section') return e.stepName;
  return 'event' in e ? e.event.nodeId : null;
}

function entryAt(e: LogEntry): number {
  return e.kind === 'fold' ? (e.sections[0]?.at ?? 0) : e.at;
}
