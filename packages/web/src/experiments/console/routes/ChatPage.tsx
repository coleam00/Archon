import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { useNavigate, useParams } from 'react-router';
import { ChatStream } from '../components/ChatStream';
import { ChatComposer } from '../components/ChatComposer';
import { ProjectViewTabs } from '../components/ProjectViewTabs';
import { WorkingIndicator } from '../components/WorkingIndicator';
import { WorkflowDock } from '../components/WorkflowDock';
import { EmptyState } from '../components/EmptyState';
import { SELECT_CLASS_COMPACT, SelectShell } from '../components/SettingsFormPrimitives';
import { StreamContextProvider } from '../lib/stream-context';
import { useConversationSSE } from '../lib/sse';
import { EMPTY_DRAFT, useChatDrafts } from '../lib/chat-drafts';
import { followTail } from '../lib/follow-tail';
import { relativeTime } from '../lib/format';
import { errorDetail } from '../lib/http';
import { readPreference, writePreference } from '../lib/browser-preference';
import { useEntity, invalidate } from '../store/cache';
import { ALL_SCOPE, K, type Scope } from '../store/keys';
import * as skill from '../skills';
import type { Project } from '../primitives/project';
import { projectPath } from '../primitives/run';
import type { Message } from '../primitives/message';
import type { ConversationSummary } from '../primitives/conversation';

// While a turn is active, refetch messages on this cadence so streamed replies
// still surface if a per-conversation SSE event is dropped (cross-origin
// EventSource in dev can miss bursts). Mirrors RunDetailPage's safety-net poll.
const ACTIVE_POLL_MS = 3000;
// Consider the turn done once the trailing message is an assistant reply that
// has stayed stable this long, unless the server still reports the turn locked.
const SETTLE_MS = 6000;
// Hard cap so a turn that never produces a reply (server error, etc.) can't
// disable the composer forever. It does not apply while the server reports the
// conversation locked.
const MAX_WAIT_MS = 300_000;
// Distance from the bottom (px) within which we treat the scroll as "at bottom"
// — drives both auto-scroll stickiness and the jump-to-bottom button's visibility.
const NEAR_BOTTOM_PX = 120;

// The chat a person last had open in a scope: a project, or none. Starting a run from the
// draft card creates a web conversation of its own, so "the most recent web conversation"
// alone would replace the person's chat with that run's after a reload.
const chatKey = (scope: Scope): string => `archon.console.chat.${scope}`;

/**
 * `/console/chat`, the chat that belongs to no project, and `/console/p/:projectId/chat`, a tab
 * of its project. Going from one to another starts the page over instead of keeping the
 * other's conversation, except when the open chat itself moved: then the page follows it to
 * its new address and keeps what it holds, unsent text included.
 */
export function ChatPage(): ReactElement {
  const { projectId } = useParams<{ projectId?: string }>();
  const scope: Scope = projectId ?? ALL_SCOPE;
  const navigate = useNavigate();

  // `visit` keys the chat; `movingTo` is the one scope change that does not start it over.
  const [page, setPage] = useState<{ scope: Scope; visit: number; movingTo?: Scope }>({
    scope,
    visit: 0,
  });
  if (page.scope !== scope) {
    setPage({ scope, visit: page.movingTo === scope ? page.visit : page.visit + 1 });
  }

  const followChat = useCallback(
    (chatId: string, to: string | null): void => {
      const target: Scope = to ?? ALL_SCOPE;
      writePreference(chatKey(target), chatId);
      invalidate(K.conversations(scope));
      invalidate(K.conversations(target));
      setPage(current => ({ ...current, movingTo: target }));
      // Replace: the address being left no longer shows this chat.
      navigate(to === null ? '/console/chat' : projectPath(to, 'chat'), { replace: true });
    },
    [scope, navigate]
  );

  return <ScopedChat key={page.visit} projectId={projectId} onMoved={followChat} />;
}

/**
 * The chat of one scope: a project, or none.
 *
 * Conversation model: one active conversation at a time, the one this browser last
 * had open in the scope, else the most-recent web conversation, else created lazily
 * on first send. The header's picker switches between the scope's web conversations
 * or starts a new one. When the open chat's project turns out to be another one,
 * `onMoved` moves the page to it, and this component stays mounted with a new `projectId`.
 *
 * Data flow mirrors RunDetailPage: load messages via useEntity(K.messages),
 * keep live via useConversationSSE (invalidate → refetch), render with the
 * shared MessageItem/ToolCallItem cards inside a StreamContextProvider.
 */
function ScopedChat({
  projectId,
  onMoved,
}: {
  projectId: string | undefined;
  onMoved: (chatId: string, projectId: string | null) => void;
}): ReactElement {
  const scope: Scope = projectId ?? ALL_SCOPE;

  const { data: conversations, error: conversationsError } = useEntity<ConversationSummary[]>(
    K.conversations(scope),
    () => skill.listConversations(projectId)
  );

  // Active conversation: null until one is picked, created by the first send, or
  // while the person has asked for a new chat.
  const [activeConvId, setActiveConvId] = useState<string | null>(null);
  const [newChat, setNewChat] = useState(false);
  // The chat that is open when a send's answer arrives, which need not be the one it was sent from.
  const openChatRef = useRef(activeConvId);
  openChatRef.current = activeConvId;
  const { draftOf, update: updateDraft, giveBack, move: moveDraft } = useChatDrafts();
  const draft = draftOf(activeConvId);
  useEffect(() => {
    if (activeConvId !== null || newChat) return;
    const stored = readPreference(chatKey(scope));
    const pick = conversations?.find(c => c.id === stored) ?? conversations?.[0];
    if (pick === undefined) return;
    setActiveConvId(pick.id);
    moveDraft(null, pick.id);
  }, [conversations, activeConvId, newChat, scope, moveDraft]);

  const { data: messages, error: messagesError } = useEntity<Message[]>(
    activeConvId !== null ? K.messages(activeConvId) : 'noop:no-conv',
    () => (activeConvId !== null ? skill.listMessages(activeConvId) : Promise.resolve([]))
  );

  // `busy` = a reply is pending → composer disabled (Stop shown) + recovery poll.
  // The server's lock events are authoritative: lock:true keeps the turn busy through
  // message silence, lock:false ends it at once, also when no reply was stored. While
  // the server has not said (the per-conversation SSE can drop or never connect,
  // cross-origin in dev), message content and the send action decide.
  const [busy, setBusy] = useState(false);
  // Why a Stop failed. Why a send failed is in the draft of the chat it was sent from.
  const [error, setError] = useState<string | null>(null);
  // Non-error advisory (distinct channel from `error` so it doesn't read as a
  // send failure) — files dropped from a first message, or the server's warning that
  // a reply could not be saved. It never changes `busy`: a save can fail mid-turn.
  const [notice, setNotice] = useState<string | null>(null);

  // Turn-completion state. The settle timer (below) is the correctness floor — it
  // works even when SSE is absent. The SSE lock event is a fast-path on top of it.
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settleSigRef = useRef('');
  // The server's own word on whether a turn is running (SSE conversation_lock). While
  // `locked`, message silence does not end the turn: a long tool call is quiet, and the
  // Stop control must stay for as long as the reply can still be stopped. While
  // `unlocked`, a trailing user message does not start one: its reply was lost.
  const serverTurnRef = useRef<'unknown' | 'locked' | 'unlocked'>('unknown');
  // The reply a Stop names: the turn the latest lock event said started, or the one this
  // page's send started. A stop names it so it never stops the reply queued after it.
  const turnIdRef = useRef<string | undefined>(undefined);

  // SSE: invalidates the message cache when the server stored messages. Via onLockChange,
  // conversation_lock:true holds `busy` against the settle timer and
  // conversation_lock:false clears it at once instead of waiting out SETTLE_MS. Must be
  // useCallback-stable — the hook's effect depends on it, so an inline lambda
  // would reconnect the EventSource on every render.
  const onLockChange = useCallback((locked: boolean, turnId: string | undefined): void => {
    serverTurnRef.current = locked ? 'locked' : 'unlocked';
    if (locked) {
      if (turnId !== undefined) turnIdRef.current = turnId;
      setBusy(true);
      return;
    }
    turnIdRef.current = undefined;
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    setBusy(false);
  }, []);
  // A stream that closed for good reports no more locks, so the last one it reported
  // stops counting and the settle timer and cap decide again.
  const onStreamClosed = useCallback((): void => {
    serverTurnRef.current = 'unknown';
  }, []);
  useConversationSSE(activeConvId, onLockChange, onStreamClosed, setNotice);

  // Derive turn state from the trailing message: a user message means a reply
  // is pending, unless the server said that no turn is running; once an assistant
  // reply lands and stays stable for SETTLE_MS the turn is done. This also recovers a
  // reload mid-turn (trailing user message).
  useEffect(() => {
    const list = messages ?? [];
    const last = list[list.length - 1];
    if (last === undefined) return;
    if (last.role === 'user') {
      settleSigRef.current = '';
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      if (serverTurnRef.current !== 'unlocked') setBusy(true);
      return;
    }
    // Trailing message is an assistant/system reply. Arm the settle timer once;
    // re-arm only on real content change so identical poll refetches (same sig)
    // don't reset it forever.
    const sig = `${list.length}:${last.id}`;
    if (sig === settleSigRef.current) return;
    settleSigRef.current = sig;
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = setTimeout(() => {
      if (serverTurnRef.current !== 'locked') setBusy(false);
    }, SETTLE_MS);
  }, [messages]);
  useEffect(
    () => (): void => {
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    },
    []
  );

  // Recovery poll: while a reply is pending, refetch messages on a cadence so a
  // dropped or absent SSE event can't hide the reply. Hard-caps at MAX_WAIT_MS.
  const busySinceRef = useRef(0);
  useEffect(() => {
    if (!busy || activeConvId === null) return;
    busySinceRef.current = Date.now();
    const id = setInterval(() => {
      // The cap guards against a turn nobody reports on. A lock the server holds is a
      // report: a reconnect's lock snapshot corrects a stale one, and a stream that
      // closed for good drops it (onStreamClosed).
      if (Date.now() - busySinceRef.current > MAX_WAIT_MS && serverTurnRef.current !== 'locked') {
        setBusy(false);
        return;
      }
      invalidate(K.messages(activeConvId));
    }, ACTIVE_POLL_MS);
    return (): void => {
      clearInterval(id);
    };
  }, [busy, activeConvId]);

  // A turn can change the chat's project (`/setproject`, `/detach-project`, a run started on
  // another project), so read which one it has when it is opened and after each turn. Not
  // through the cache: it serves a kept value first, and an old project would move the page.
  useEffect(() => {
    if (busy || activeConvId === null) return;
    let outdated = false;
    skill.getConversation(activeConvId).then(
      chat => {
        if (outdated || chat.projectId === (projectId ?? null)) return;
        updateDraft(null, () => EMPTY_DRAFT); // the new chat's draft belongs to the scope being left
        onMoved(activeConvId, chat.projectId);
      },
      (e: unknown) => {
        if (outdated) return;
        const failure = `Could not check which project this chat belongs to: ${errorDetail(e)}`;
        setNotice(shown => shown ?? failure);
      }
    );
    return (): void => {
      outdated = true;
    };
  }, [busy, activeConvId, projectId, onMoved, updateDraft]);

  // Reveal the raw tool trace inline (toggled from the working indicator).
  const [showTools, setShowTools] = useState(false);

  const onSend = (): void => {
    const chat = activeConvId;
    const sent = draft;
    const text = sent.text.trim();
    const files = sent.files.length > 0 ? sent.files.map(f => f.file) : undefined;
    updateDraft(chat, () => EMPTY_DRAFT);
    // A conversation list that loads during the send must not open another chat.
    if (chat === null) setNewChat(true);
    setError(null);
    setNotice(null);
    setBusy(true); // optimistic: disable the composer immediately
    // What the server said is about the time before this send. Forget it before the
    // POST, because the new turn's lock event can arrive before the POST returns.
    const turnBeforeSend = serverTurnRef.current;
    serverTurnRef.current = 'unknown';
    void (async (): Promise<void> => {
      try {
        if (chat === null) {
          const conv = await skill.createConversation(projectId, text);
          turnIdRef.current = conv.turnId;
          setActiveConvId(conv.conversationId);
          moveDraft(null, conv.conversationId);
          setNewChat(false);
          writePreference(chatKey(scope), conv.conversationId);
          invalidate(K.conversations(scope));
          invalidate(K.messages(conv.conversationId));
          // createConversation is JSON-only — files can't ride the first message.
          // Surface it as a non-error notice (not silently dropped); phrased so
          // it's actionable once the agent replies (the composer is locked while
          // `busy`), not "now".
          if (files !== undefined) {
            setNotice(
              "Files aren't attached to the first message of a new chat — re-attach and send them once the chat has started."
            );
          }
        } else {
          turnIdRef.current = await skill.sendMessage(chat, text, files);
          writePreference(chatKey(scope), chat);
          invalidate(K.messages(chat));
        }
      } catch (e: unknown) {
        giveBack(chat, sent, e instanceof Error ? e.message : 'Send failed.');
        // After a switch, the Stop error and turn state below are about the chat that is open now.
        if (openChatRef.current !== chat) return;
        setError(null); // a Stop that failed during the send must not hide why the send failed
        setBusy(false); // unblock so the user can retry
        // No turn started, so the server's earlier word holds unless it has spoken since.
        if (serverTurnRef.current === 'unknown') serverTurnRef.current = turnBeforeSend;
      }
      // On success `busy` stays true until the settle detector sees the reply.
    })();
  };

  // `busy` is not cleared here: the server's lock release (SSE) or the stop marker
  // message (settle detector) returns the composer to idle once the turn has ended.
  const onStop = (): void => {
    if (activeConvId === null) return;
    const turnId = turnIdRef.current;
    if (turnId === undefined) {
      setError('Stop failed: the server has not said which reply is running yet.');
      return;
    }
    skill.cancelConversation(activeConvId, turnId).catch((e: unknown) => {
      setError(e instanceof Error ? e.message : 'Stop failed.');
    });
  };

  const selectConversation = (conversationId: string | null): void => {
    setActiveConvId(conversationId);
    setNewChat(conversationId === null);
    writePreference(chatKey(scope), conversationId);
    setError(null);
    setNotice(null);
    serverTurnRef.current = 'unknown';
    turnIdRef.current = undefined;
    setBusy(false);
  };

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  // Follow intent comes from navigation, never from geometry after content grows.
  // The callback ref owns the observer across conditional content mounts.
  const contentRef = useCallback((node: HTMLDivElement | null): (() => void) | undefined => {
    if (node === null) return undefined;
    lastBottomRef.current = true;
    setAtBottom(true);
    const observer = new ResizeObserver(() => {
      followTail(scrollRef.current, lastBottomRef.current);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  const handleScroll = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    lastBottomRef.current = near;
    setAtBottom(near);
  }, []);
  const scrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    lastBottomRef.current = true;
    setAtBottom(true);
    followTail(el, true);
  }, []);

  const messageList = messages ?? [];

  // Surface a failed (re)load of the conversation list or message history — a
  // revalidation can fail silently (network blip, server restart) and otherwise
  // leave stale/empty data with no signal. Send errors take precedence.
  const loadError = messagesError ?? conversationsError;

  // Current activity for the working indicator: the latest tool the agent
  // invoked in the in-flight turn (walk back to the last user message).
  const currentActivity = useMemo<string | null>(() => {
    for (let i = messageList.length - 1; i >= 0; i--) {
      const m = messageList[i];
      if (m === undefined) continue;
      if (m.role === 'user') break;
      if (m.role === 'assistant' && m.toolCalls.length > 0) {
        return m.toolCalls[m.toolCalls.length - 1]?.name ?? null;
      }
    }
    return null;
  }, [messageList]);

  return (
    <section className="flex h-full flex-col">
      <ChatHeader projectId={projectId}>
        <ConversationPicker
          conversations={conversations ?? []}
          active={activeConvId}
          onSelect={selectConversation}
        />
      </ChatHeader>

      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto px-7.5 pt-6.5 pb-4.5"
        >
          {/* Match the composer's centered 940px column (design: .stream-inner) */}
          <div ref={contentRef} className="mx-auto max-w-235">
            {messageList.length === 0 && !busy ? (
              <EmptyState
                title="No messages yet."
                hint={
                  projectId === undefined
                    ? 'Ask what is running or what needs you in any project, or name a project and tell it what to run.'
                    : 'Ask the agent about this project, or tell it what to run.'
                }
              />
            ) : (
              <StreamContextProvider value={{ runStartedAt: null }}>
                <ChatStream messages={messageList} showTools={showTools} />
                {busy ? (
                  <WorkingIndicator
                    activity={currentActivity}
                    expanded={showTools}
                    onToggle={() => {
                      setShowTools(v => !v);
                    }}
                  />
                ) : null}
              </StreamContextProvider>
            )}
          </div>
        </div>
        {!atBottom ? (
          <button
            type="button"
            onClick={scrollToBottom}
            aria-label="Jump to bottom"
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-surface-elevated px-3 py-1 text-console-11 text-text-secondary shadow-md transition-colors hover:text-text-primary"
          >
            <span aria-hidden>↓</span>
            Jump to bottom
          </button>
        ) : null}
      </div>

      <WorkflowDock projectId={projectId} />

      {notice !== null ? (
        <div className="shrink-0 border-t border-warning/30 bg-warning/[0.06] px-6 py-2 font-mono text-console-11 text-warning">
          {notice}
        </div>
      ) : null}

      <ChatError error={error ?? draft.sendError} loadError={loadError} />

      <ChatComposer
        draft={draft}
        onDraftChange={change => {
          updateDraft(activeConvId, change);
        }}
        onSend={onSend}
        disabled={busy}
        onStop={activeConvId !== null ? onStop : undefined}
      />
    </section>
  );
}

/** Names the chat's scope: the project with its tabs, or all projects. */
function ChatHeader({
  projectId,
  children,
}: {
  projectId: string | undefined;
  children: ReactNode;
}): ReactElement {
  const { data: project } = useEntity<Project | null>(
    projectId !== undefined ? K.project(projectId) : 'noop:scope-all',
    () => (projectId !== undefined ? skill.getProject(projectId) : Promise.resolve(null))
  );

  return (
    <header className="flex flex-col gap-3 border-b border-border px-6 py-4">
      <div className="flex items-baseline justify-between gap-4">
        <div className="min-w-0">
          <h1 className="truncate text-base font-medium text-text-primary">
            {projectId === undefined ? 'Chat' : (project?.name ?? 'Project')}
          </h1>
          <p className="text-xs text-text-tertiary">
            {projectId === undefined ? 'All projects' : (project?.path ?? 'Loading…')}
          </p>
        </div>
        {children}
      </div>
      {projectId === undefined ? null : <ProjectViewTabs projectId={projectId} active="chat" />}
    </header>
  );
}

function ChatError({
  error,
  loadError,
}: {
  error: string | null;
  loadError: Error | undefined;
}): ReactElement | null {
  return error !== null || loadError !== undefined ? (
    <div className="shrink-0 border-t border-error/30 bg-error/[0.06] px-6 py-2 font-mono text-console-11 text-error">
      {error ?? `Failed to load chat: ${loadError?.message ?? 'unknown error'}`}
    </div>
  ) : null;
}

/** Switches between the web conversations of the chat's scope, or to a new one. */
function ConversationPicker({
  conversations,
  active,
  onSelect,
}: {
  conversations: ConversationSummary[];
  active: string | null;
  onSelect: (conversationId: string | null) => void;
}): ReactElement | null {
  if (conversations.length === 0) return null;
  return (
    <SelectShell className="w-70 max-w-[40vw] shrink-0">
      <select
        aria-label="Conversation"
        value={active ?? ''}
        onChange={e => {
          onSelect(e.target.value === '' ? null : e.target.value);
        }}
        className={SELECT_CLASS_COMPACT}
      >
        <option value="">New chat</option>
        {conversations.map(c => (
          <option key={c.id} value={c.id}>
            {c.title ?? 'Untitled'}
            {c.lastActivityAt !== null ? ` · ${relativeTime(c.lastActivityAt)}` : ''}
          </option>
        ))}
      </select>
    </SelectShell>
  );
}
