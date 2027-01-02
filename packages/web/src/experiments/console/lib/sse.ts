/**
 * Console SSE wiring.
 *
 * Three streams are exposed by the server:
 *   /api/stream/__dashboard__       — multiplexed workflow events for every run
 *   /api/stream/<conversationId>    — per-conversation events (messages_stored, conversation_lock, workflow_*, …)
 *   /api/runs/attention/stream      — the attention queue's opens and closes, asks on items included
 *
 * The console treats most of them as cache-invalidation triggers: an event lands,
 * the relevant cache key is invalidated, `useEntity` refetches authoritative
 * state from the API. The list+detail surfaces don't need to interpret event
 * payloads — they just need to know "data changed, ask again."
 *
 * Provider events are the exception. A run streams thousands, and each frame carries
 * the engine's record unchanged, so `workflow_provider_event` frames are appended to
 * the provider-event store (lib/provider-events.ts) instead of triggering a refetch.
 */

import { useEffect } from 'react';
import { get, invalidate } from '../store/cache';
import type { RunsAttention } from '../primitives/run';
import { K } from './../store/keys';
import type { components } from '@/lib/api.generated';
import { withBasePath } from '@/lib/base-path';
import { ATTENTION_SSE_PATH, DASHBOARD_SSE_PATH } from './sse-endpoints';
import { attentionChanged, runChanged, runProgressed, startsChanged } from './changes';
import { providerEventStore, type ProviderEventRecord } from './provider-events';
import { createThrottledInvalidator } from './throttled-invalidator';

type ConversationLock = components['schemas']['ConversationLockSseEvent'];
type Warning = components['schemas']['WarningSseEvent'];

/** The server's own names for the events, so a rename there fails the type-check here. */
const CONVERSATION_LOCK: ConversationLock['type'] = 'conversation_lock';
const DAG_NODE: components['schemas']['DagNodeSseEvent']['type'] = 'dag_node';
const MESSAGES_STORED: components['schemas']['MessagesStoredSseEvent']['type'] = 'messages_stored';
const STARTS_CHANGED: components['schemas']['StartsChangedSseEvent']['type'] = 'starts_changed';
const WARNING: Warning['type'] = 'warning';
const WORKFLOW_STEP: components['schemas']['WorkflowStepSseEvent']['type'] = 'workflow_step';

interface ParsedEvent {
  type?: string;
  /** On an attention stream line: whether it asks for someone (`attentionWatchReader`). */
  needs?: string;
  /** On an `attention` line: the queue item, whose `ref` the attention list also holds. */
  item?: { ref?: string };
  runId?: string;
  locked?: ConversationLock['locked'];
  /** On a `conversation_lock` that a starting reply emits: the turn a Stop names. */
  turnId?: ConversationLock['turnId'];
  /** On a `warning`: the text to show. */
  message?: Warning['message'];
  nodeId?: string;
  status?: string;
}

function parse(raw: string): ParsedEvent | null {
  try {
    return JSON.parse(raw) as ParsedEvent;
  } catch {
    return null;
  }
}

/**
 * Subscribe to the dashboard SSE stream, refresh what each lifecycle change makes stale
 * (`lib/changes.ts`), and report the changed run to `onRunChanged` (keep it
 * stable: a new callback reconnects). Mounted once, at the console root, so
 * every route stays live across navigation.
 *
 * Events we care about:
 *   workflow_status   — run created / status changed / completed / failed
 *   dag_node          — active-node lifecycle changes, rendered together on
 *                       each ActiveRunCard
 *   workflow_step     — one iteration of a loop started / completed / failed
 *   starts_changed    — a start, a hold or a run row may have changed, before the run sends an
 *                       event of its own. The server keeps none for a page that is away, so a
 *                       reconnect reads the lists again too
 */
export function useDashboardSSE(onRunChanged: (runId: string) => void): void {
  useEffect(() => {
    const es = new EventSource(withBasePath(DASHBOARD_SSE_PATH));
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const throttled = createThrottledInvalidator({
      invalidate,
      isHidden: () => document.hidden,
      setTimer: (callback, ms) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          callback();
        }, ms);
        timers.add(timer);
      },
    });
    const onVisibility = (): void => {
      if (!document.hidden) throttled.shown();
    };
    document.addEventListener('visibilitychange', onVisibility);

    let opened = false;
    es.onopen = (): void => {
      if (opened) startsChanged(throttled.invalidate);
      opened = true;
    };

    es.onmessage = (e: MessageEvent<string>): void => {
      const ev = parse(e.data);
      if (ev?.type === undefined || ev.type === 'heartbeat') return;
      if (ev.type === STARTS_CHANGED) startsChanged(throttled.invalidate);
      if (ev.type === 'workflow_status' || ev.type === DAG_NODE || ev.type === WORKFLOW_STEP) {
        if (typeof ev.runId !== 'string') return;
        // A status change refreshes the attention lists too: a run can stop waiting for an
        // owner, which the attention stream sends no line for.
        const changed = ev.type === 'workflow_status' ? runChanged : runProgressed;
        changed(ev.runId, throttled.invalidate);
        onRunChanged(ev.runId);
      }
    };

    // EventSource auto-reconnects on transient errors; we only surface a
    // warn when the connection has permanently closed so dropped streams
    // aren't completely silent (the 30s safety-net poll in RunDetailPage
    // covers the actual recovery; this is purely an observability hook).
    es.onerror = (): void => {
      if (es.readyState === EventSource.CLOSED) {
        console.warn('[console-sse] dashboard stream closed');
      }
    };

    return (): void => {
      es.close();
      document.removeEventListener('visibilitychange', onVisibility);
      for (const timer of timers) clearTimeout(timer);
    };
  }, [onRunChanged]);
}

/** What the install's attention list holds, undefined until its first read is in. */
function listedRefs(): RunsAttention['refs'] | undefined {
  return (get(K.attention) as RunsAttention | undefined)?.refs;
}

/**
 * Subscribe to the attention stream and refetch the attention list when an item opens or
 * closes. An ask a completed run left changes no run, so the dashboard stream never tells
 * of it. Lines are only a cue: the list stays the one source of what is open.
 *
 * A stream opens with the open set, then `ready`. That replay is what the page's own first
 * reads already show, so it refetches nothing: refetching it reread the attention list and
 * every board window once more on each page load. The one exception is an item that opened
 * between the list's read and the stream's open set: at `ready`, a replayed item that needs
 * someone and that the loaded list does not hold refetches once (#286). A list still loading
 * at `ready` is not compared, so an item that opened just before the stream's open set can
 * still wait for the next line, and so does an item that closed in that gap.
 * After `ready`, an item that opens and needs someone, or closes, refetches. A run whose owner is
 * gone has a line of its own, which each connect sends again after `ready`; it refetches only
 * while the loaded list does not hold the run, whose id is the item's ref. The server sends
 * the open set and `ready` on every connect, EventSource's own reconnects included, so each
 * connect starts a replay again; changes past the resumed cursor come after its `ready`.
 *
 * On `cursor_invalid` the server ends the stream, and a plain reconnect would resend the
 * same `Last-Event-ID`, so the stream is opened afresh instead, with one refetch for what was
 * missed.
 */
export function useAttentionStreamSSE(): void {
  useEffect(() => {
    let es: EventSource;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    // Several items opening or closing at once send a burst of lines; one refetch covers it.
    const scheduleRefetch = (): void => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        attentionChanged();
      }, 100);
    };
    const open = (): void => {
      es = new EventSource(withBasePath(ATTENTION_SSE_PATH));
      let replaying = true;
      // The refs of the replayed items that need someone, compared with the list at `ready`.
      let replayed: string[] = [];
      es.onopen = (): void => {
        replaying = true;
        replayed = [];
      };
      es.onmessage = (e: MessageEvent<string>): void => {
        const line = parse(e.data);
        if (line?.type === 'ready') {
          replaying = false;
          const listed = listedRefs();
          if (listed !== undefined && replayed.some(ref => !listed.has(ref))) scheduleRefetch();
          replayed = [];
        } else if (line?.type === 'error') {
          es.close();
          scheduleRefetch();
          open();
        } else if (replaying) {
          if (
            line?.type === 'attention' &&
            line.needs !== 'nothing' &&
            line.item?.ref !== undefined
          )
            replayed.push(line.item.ref);
        } else if (
          (line?.type === 'attention' && line.needs !== 'nothing') ||
          (line?.type === 'owner_lost' && listedRefs()?.has(line.runId ?? '') !== true) ||
          line?.type === 'resolved'
        )
          scheduleRefetch();
      };
      es.onerror = (): void => {
        if (es.readyState === EventSource.CLOSED) {
          console.warn('[console-sse] attention stream closed');
        }
      };
    };
    open();
    return (): void => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      es.close();
    };
  }, []);
}

function conversationStreamUrl(conversationPlatformId: string): string {
  return withBasePath(`/api/stream/${encodeURIComponent(conversationPlatformId)}`);
}

/**
 * Subscribe to a single run's conversation stream and invalidate the detail
 * caches on every interesting event. Skips connecting until a platform
 * conversation id is known.
 *
 * Events we care about:
 *   messages_stored                — the server stored messages → messages changed
 *   workflow_provider_event        — appended to the provider-event store, no refetch
 *   workflow_status / dag_node     — run status or node lifecycle changed
 *
 * A reconnect, or a node reaching a terminal state, asks the provider-event store to
 * fetch whatever frames the page may have missed.
 */
export function useRunStreamSSE(conversationPlatformId: string | null, runId: string | null): void {
  useEffect(() => {
    if (conversationPlatformId === null || runId === null) return;

    const es = new EventSource(conversationStreamUrl(conversationPlatformId));

    let messagesDirty = false;
    let runDirty = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let opened = false;

    es.onopen = (): void => {
      // EventSource reconnects on its own; frames sent while it was away are lost.
      if (opened) providerEventStore.catchUp(runId);
      opened = true;
    };

    // Coalesce bursts: a node's end sends several events at once. 100ms is fast
    // enough to feel live and slow enough to dedupe.
    const scheduleFlush = (): void => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        if (messagesDirty) {
          invalidate(K.messages(conversationPlatformId));
          messagesDirty = false;
        }
        if (runDirty) {
          invalidate(K.run(runId));
          runDirty = false;
        }
      }, 100);
    };

    es.onmessage = (e: MessageEvent<string>): void => {
      const ev = parse(e.data);
      if (ev?.type === undefined || ev.type === 'heartbeat') return;

      switch (ev.type) {
        case 'workflow_provider_event': {
          // The frame is the engine's record plus the channel's `type`.
          const frame = JSON.parse(e.data) as ProviderEventRecord;
          providerEventStore.receive({
            runId: frame.runId,
            stepName: frame.stepName,
            attemptId: frame.attemptId,
            seq: frame.seq,
            observedAt: frame.observedAt,
            event: frame.event,
          });
          return;
        }
        case MESSAGES_STORED:
          messagesDirty = true;
          break;
        case DAG_NODE:
          if (
            typeof ev.nodeId === 'string' &&
            (ev.status === 'completed' || ev.status === 'failed')
          ) {
            providerEventStore.nodeFinished(runId, ev.nodeId);
          }
          runDirty = true;
          break;
        case 'workflow_status':
        case WORKFLOW_STEP:
        case 'workflow_artifact':
        case 'workflow_dispatch':
          runDirty = true;
          break;
        // Other event types (text, tool_call, system_status, etc.) don't change
        // persisted state we render — ignore.
        default:
          return;
      }
      scheduleFlush();
    };

    es.onerror = (): void => {
      if (es.readyState === EventSource.CLOSED) {
        console.warn('[console-sse] conversation stream closed', { conversationPlatformId });
      }
    };

    return (): void => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      es.close();
    };
  }, [conversationPlatformId, runId]);
}

/**
 * Subscribe to a conversation stream for a pure chat view (no associated run).
 * It invalidates the message cache when the server stored messages and on lock release,
 * and surfaces the conversation lock, so the composer can disable while the agent is
 * responding, and the server's warnings. Keep the callbacks stable: a new one reconnects.
 *
 *   messages_stored        → messages changed (debounced refetch)
 *   conversation_lock      → refetch on unlock + onLockChange(locked, turnId)
 *   warning                → onWarning(message), for example a reply that could not be saved
 *   stream closed for good → onStreamClosed(): no further lock event will arrive
 */
export function useConversationSSE(
  conversationPlatformId: string | null,
  onLockChange?: (locked: boolean, turnId: string | undefined) => void,
  onStreamClosed?: () => void,
  onWarning?: (message: string) => void
): void {
  useEffect(() => {
    if (conversationPlatformId === null) return;

    const es = new EventSource(conversationStreamUrl(conversationPlatformId));

    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    es.onmessage = (e: MessageEvent<string>): void => {
      const ev = parse(e.data);
      if (ev?.type === undefined || ev.type === 'heartbeat') return;

      switch (ev.type) {
        case MESSAGES_STORED:
          flushTimer ??= setTimeout(() => {
            flushTimer = null;
            invalidate(K.messages(conversationPlatformId));
          }, 100);
          break;
        case WARNING:
          if (typeof ev.message === 'string') onWarning?.(ev.message);
          break;
        case CONVERSATION_LOCK:
          // The turn's last save is done before the unlock, so this read covers a
          // `messages_stored` still waiting here, and one a dropped stream missed.
          if (ev.locked === false) {
            if (flushTimer !== null) clearTimeout(flushTimer);
            flushTimer = null;
            invalidate(K.messages(conversationPlatformId));
          }
          if (typeof ev.locked === 'boolean') onLockChange?.(ev.locked, ev.turnId);
          break;
        // No run-detail cache here; ignore workflow_* and everything else.
        default:
          return;
      }
    };

    es.onerror = (): void => {
      if (es.readyState === EventSource.CLOSED) {
        console.warn('[console-sse] conversation stream closed', { conversationPlatformId });
        onStreamClosed?.();
      }
    };

    return (): void => {
      if (flushTimer !== null) clearTimeout(flushTimer);
      es.close();
    };
  }, [conversationPlatformId, onLockChange, onStreamClosed, onWarning]);
}
