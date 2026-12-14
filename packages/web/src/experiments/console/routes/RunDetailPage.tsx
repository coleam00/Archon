import { useStuckRun } from '../lib/use-stuck-run';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useKeymap, type Binding } from '../lib/keymap';
import { useRunDetailSelection } from '../lib/use-run-detail-selection';
import { RunDetailHeader } from '../components/RunDetailHeader';
import { RunStream } from '../components/RunStream';
import { RunActionBar } from '../components/RunActionBar';
import { StuckRunActions } from '../components/StuckRunActions';
import { StreamToolbar, type DetailView } from '../components/StreamToolbar';
import { ApprovalContext } from '../components/ApprovalContext';
import { ApprovalPanel } from '../components/ApprovalPanel';
import { AttentionAnswerPanel } from '../components/AttentionAnswerPanel';
import { SubRunsBlock } from '../components/SubRunsBlock';
import { RunGraphPanel } from '../components/RunGraphPanel';
import { ArtifactPanel } from '../components/ArtifactPanel';
import { RunStartedLine, RunFinishedLine } from '../components/RunLifecycle';
import { StreamContextProvider } from '../lib/stream-context';
import { useRunStreamSSE } from '../lib/sse';
import { providerEventStore, useRunProviderEvents } from '../lib/provider-events';
import { buildRunLog, LOG_FILTERS, type LogFilter } from '../lib/run-log';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { projectPath, runMessageConversationId } from '../primitives/run';
import { isRunLive } from '../lib/run-status';
import { foldNodeRuns } from '../primitives/event';
import type { Message } from '../primitives/message';
import type { Project } from '../primitives/project';
import type { ArtifactFile } from '../skills/runs';

type RunDetailView = Awaited<ReturnType<typeof skill.getRun>>;

/**
 * Run detail — the "logs" page, promoted out of a hidden tab.
 *
 * Data sources:
 *   - skill.getRun(id)     → run metadata + workflow_events + known paths
 *   - skill.listMessages() → conversation messages (assistant text, user input,
 *                            persisted tool calls in metadata)
 *   - provider events      → each node's turns and tool calls (lib/provider-events.ts)
 *
 * `buildRunLog` (lib/run-log.ts) builds the log from all three. Paused runs render the
 * ApprovalContext + ApprovalPanel at the bottom of the stream so the user can
 * answer the gate in place.
 *
 * Updates flow through SSE (lib/sse.ts) with a 30s safety-net refetch
 * for runs that are still running/paused.
 */
const TOGGLE_KEYS = {
  system: 'archon.console.showSystem',
  fullPaths: 'archon.console.showFullPaths',
} as const;
const LOG_FILTER_KEY = 'archon.console.logFilter';

const NEAR_BOTTOM_PX = 120;

function readToggle(key: string, defaultOn: boolean): boolean {
  try {
    const stored = localStorage.getItem(key);
    if (stored === null) return defaultOn;
    return stored === '1';
  } catch {
    return defaultOn;
  }
}

function writeToggle(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function readLogFilter(): LogFilter {
  try {
    const stored = localStorage.getItem(LOG_FILTER_KEY);
    return LOG_FILTERS.find(f => f === stored) ?? 'all';
  } catch {
    return 'all';
  }
}

function writeLogFilter(value: LogFilter): void {
  try {
    localStorage.setItem(LOG_FILTER_KEY, value);
  } catch {
    /* ignore */
  }
}

// Approve/Reject keymap bindings fire the matching button's click event
// rather than lifting ApprovalPanel's internal state — keeps the panel
// self-contained and avoids prop drilling for a paused-only shortcut.
function clickEnabledButton(selector: string): void {
  const el = document.querySelector<HTMLButtonElement>(selector);
  if (el !== null && !el.disabled) el.click();
}

function clickApprove(): void {
  clickEnabledButton('[data-keymap-approve]');
}

function clickReject(): void {
  clickEnabledButton('[data-keymap-reject]');
}

interface RunDetailKeymap {
  isPaused: boolean;
  goBack: () => void;
  selectView: (next: DetailView) => void;
  cycleLogFilter: () => void;
  toggleSystem: () => void;
}

function useRunDetailKeymap({
  isPaused,
  goBack,
  selectView,
  cycleLogFilter,
  toggleSystem,
}: RunDetailKeymap): void {
  const bindings = useMemo<readonly Binding[]>(
    () => [
      {
        keys: ['1'],
        label: 'Log tab',
        run: (): void => {
          selectView('log');
        },
      },
      {
        keys: ['2'],
        label: 'Graph tab',
        run: (): void => {
          selectView('graph');
        },
      },
      {
        keys: ['3'],
        label: 'Artifacts tab',
        run: (): void => {
          selectView('artifacts');
        },
      },
      { keys: ['t'], label: 'Cycle log filter', run: cycleLogFilter },
      { keys: ['s'], label: 'Toggle system', run: toggleSystem },
      {
        keys: ['a'],
        label: 'Approve',
        when: (): boolean => isPaused,
        run: clickApprove,
      },
      {
        keys: ['r'],
        label: 'Reject',
        when: (): boolean => isPaused,
        run: clickReject,
      },
      { keys: ['Escape'], label: 'Back to runs', run: goBack },
      { keys: ['h'], label: 'Back to runs', run: goBack },
    ],
    [isPaused, goBack, selectView, cycleLogFilter, toggleSystem]
  );
  useKeymap({ bindings });
}

/**
 * The run, its project, conversation messages and artifact list, kept fresh by
 * SSE plus a heartbeat refetch while the run is live.
 */
function useRunDetailData(runId: string | undefined) {
  // `Project | null` / `RunDetailView | null` rather than the `as unknown as T`
  // casts the original sentinel used — keeps the null path honest for
  // downstream readers (they can guard explicitly instead of meeting a
  // mis-typed value).
  const { data: detail, error: detailError } = useEntity<RunDetailView | null>(
    runId !== undefined ? K.run(runId) : 'noop:no-run-id',
    () => (runId !== undefined ? skill.getRun(runId) : Promise.resolve(null))
  );
  const projectId = detail?.run.projectId ?? undefined;
  const { data: project, error: projectError } = useEntity<Project | null>(
    projectId !== undefined ? K.project(projectId) : 'noop:no-project-id',
    () => (projectId !== undefined ? skill.getProject(projectId) : Promise.resolve(null))
  );

  // Messages are tied to the run's conversation — and the /messages endpoint
  // takes the *platform* conversation id, not the DB id. CLI runs expose it as
  // conversationPlatformId; chat-dispatched runs only expose the worker
  // conversation (workerPlatformId), which holds their messages (#2048). The
  // helper picks whichever is present.
  const conversationPlatformId = runMessageConversationId(detail?.run);

  const { data: messages } = useEntity<Message[]>(
    conversationPlatformId !== null
      ? K.messages(conversationPlatformId)
      : 'noop:no-conversation-id',
    () =>
      conversationPlatformId !== null
        ? skill.listMessages(conversationPlatformId)
        : Promise.resolve([])
  );

  // Live updates: subscribe to the conversation SSE stream. Events here
  // invalidate the run and messages caches; useEntity refetches authoritative
  // state. Auto-reconnects on disconnect. The hook itself no-ops while the
  // conversation id is still unknown.
  useRunStreamSSE(conversationPlatformId, runId ?? null);

  // SSE-drop safety net: if the stream silently dies (network hiccup,
  // sleep/wake, mobile transitions) the EventSource will reconnect but we
  // may have missed terminal events in the meantime. A 30s heartbeat refetch
  // while status is non-terminal catches that without being polling proper —
  // it stops the moment the run hits a terminal state.
  const status = detail?.run.status;
  useEffect(() => {
    if (runId === undefined) return;
    if (status !== 'running' && status !== 'paused') return;
    const id = setInterval(() => {
      invalidate(K.run(runId));
      invalidate(K.railAttention);
      if (conversationPlatformId !== null) {
        invalidate(K.messages(conversationPlatformId));
      }
      providerEventStore.catchUp(runId);
    }, 30000);
    return (): void => {
      clearInterval(id);
    };
  }, [runId, status, conversationPlatformId]);

  // Surface the artifact count on the tab even when the user hasn't visited
  // the panel yet. Cheap call — the server walks one directory.
  const { data: artifactFiles } = useEntity<ArtifactFile[]>(
    runId !== undefined ? K.artifacts(runId) : 'noop:no-run-id',
    () =>
      runId !== undefined ? skill.listRunArtifacts(runId) : Promise.resolve([] as ArtifactFile[])
  );

  const stuck = useStuckRun(detail?.run);

  return { detail, detailError, projectId, project, projectError, messages, artifactFiles, stuck };
}

function JumpToBottom({
  visible,
  onClick,
}: {
  visible: boolean;
  onClick: () => void;
}): ReactElement | null {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Jump to bottom"
      className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-surface-elevated px-3 py-1 text-console-11 text-text-secondary shadow-md transition-colors hover:text-text-primary"
    >
      <span aria-hidden>↓</span>
      Jump to bottom
    </button>
  );
}

/**
 * The approval gate answered in place at the bottom of a paused run's log. A parent blocked on
 * sub-runs, including one an older build paused on its gate, is `SubRunsGate`'s.
 */
function ApprovalGate({ run }: { run: RunDetailView['run'] }): ReactElement | null {
  if (run.status !== 'paused' || run.approval === null || run.approval === undefined) return null;
  if (run.attention?.kind === 'blocked_on_children') return null;
  return (
    <div className="mt-6 rounded border border-warning/30 bg-warning/[0.04] p-4">
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-warning" />
        <span className="text-console-11 font-semibold uppercase tracking-console-label text-warning">
          Waiting for approval
        </span>
      </div>
      <ApprovalContext run={run} />
      <div className="mt-2">
        <ApprovalPanel run={run} />
      </div>
    </div>
  );
}

/**
 * A parent blocked on sub-runs, at the bottom of its log: it takes no answer of its own, so
 * this links each sub-run, whose own page says what it needs.
 */
function SubRunsGate({ run }: { run: RunDetailView['run'] }): ReactElement | null {
  const attention = run.attention;
  if (run.status !== 'paused' || attention?.kind !== 'blocked_on_children') return null;
  return (
    <div className="mt-6 rounded border border-warning/30 bg-warning/[0.04] p-4 text-console-12">
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-warning" />
        <span className="text-console-11 font-semibold uppercase tracking-console-label text-warning">
          Waiting on sub-runs
        </span>
      </div>
      <SubRunsBlock childRunIds={attention.childRunIds} projectId={run.projectId} />
    </div>
  );
}

/**
 * The attention wait answered in place, with the same panel and API call as the
 * runs page's banner, so a person who opened the run does not have to go back.
 */
function AttentionGate({ run }: { run: RunDetailView['run'] }): ReactElement | null {
  const attention = run.attention;
  if (run.status !== 'paused' || attention?.kind !== 'attention') return null;
  return (
    <div className="mt-6 rounded border border-warning/30 bg-warning/[0.04] p-4">
      <div className="mb-2 flex items-center gap-2">
        <span aria-hidden className="h-2 w-2 animate-pulse rounded-full bg-warning" />
        <span className="text-console-11 font-semibold uppercase tracking-console-label text-warning">
          Waiting for your answer
        </span>
      </div>
      <p className="whitespace-pre-wrap text-sm text-text-primary">{attention.message}</p>
      <AttentionAnswerPanel run={run} attention={attention} />
    </div>
  );
}

interface RunGraphViewProps {
  run: RunDetailView['run'];
  nodes: RunDetailView['nodes'];
  projectId: string | undefined;
  project: Project | null | undefined;
  projectError: Error | undefined;
  selectedNodeId: string | null;
  onNodeSelect: (nodeId: string) => void;
}

/** The graph needs the project's checkout to read the workflow; until then, say why it is missing. */
function RunGraphView({
  run,
  nodes,
  projectId,
  project,
  projectError,
  selectedNodeId,
  onNodeSelect,
}: RunGraphViewProps): ReactElement {
  if (project !== undefined && project !== null) {
    return (
      <RunGraphPanel
        workflowName={run.workflow}
        projectCwd={project.path}
        nodes={nodes}
        live={isRunLive(run)}
        selectedNodeId={selectedNodeId}
        onNodeSelect={onNodeSelect}
      />
    );
  }
  return (
    <div className="p-6 text-console-12 text-text-tertiary">
      {projectId === undefined
        ? 'This run has no project. Its logs and artifacts are available in the other views.'
        : projectError
          ? `Could not load project: ${projectError.message}`
          : 'Loading project…'}
    </div>
  );
}

export function RunDetailPage(): ReactElement {
  const { runId } = useParams<{ projectId: string; runId: string }>();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [logFilter, setLogFilter] = useState<LogFilter>(readLogFilter);
  const [showSystem, setShowSystem] = useState<boolean>(() =>
    readToggle(TOGGLE_KEYS.system, false)
  );
  const [showFullPaths, setShowFullPaths] = useState<boolean>(() =>
    readToggle(TOGGLE_KEYS.fullPaths, false)
  );

  // Hoisted above any early returns so the hook order stays stable.
  const scrollToNode = useCallback((nodeId: string): boolean => {
    const scroller = scrollRef.current;
    const target = document.getElementById(`node-transition-${nodeId}`);
    if (scroller === null || target === null) return false;

    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const centeredTop =
      scroller.scrollTop +
      targetRect.top +
      targetRect.height / 2 -
      (scrollerRect.top + scroller.clientHeight / 2);
    const destination = Math.min(
      scroller.scrollHeight - scroller.clientHeight,
      Math.max(0, centeredTop)
    );
    const willMove = Math.abs(destination - scroller.scrollTop) > 1;

    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return willMove;
  }, []);

  const { detail, detailError, projectId, project, projectError, messages, artifactFiles, stuck } =
    useRunDetailData(runId);

  // Distinct nodes drive the node-filter dropdown — derived from the same fold
  // the stream renders, so the options match the dividers exactly.
  const nodeOptions = useMemo(
    () =>
      foldNodeRuns(detail?.events ?? [], detail?.nodes ?? []).map(r => ({
        id: r.nodeId,
        name: r.nodeName,
      })),
    [detail?.events, detail?.nodes]
  );

  // Each node's provider events load once, when the node first appears; live frames
  // are appended after that (lib/provider-events.ts).
  const providerEvents = useRunProviderEvents(runId ?? null);
  useEffect(() => {
    if (runId === undefined) return;
    for (const node of nodeOptions) providerEventStore.load(runId, node.id);
  }, [runId, nodeOptions]);

  const { view, selectedNodeId, select } = useRunDetailSelection(
    nodeOptions,
    detail !== undefined && detail !== null
  );

  // One build feeds both the stream and the toolbar counts, so they cannot disagree.
  const runStatus = detail?.run.status;
  const waitingNodeId = runStatus === 'paused' ? (detail?.run.wait?.nodeId ?? null) : null;
  const log = useMemo(
    () =>
      buildRunLog({
        messages: messages ?? [],
        events: detail?.events ?? [],
        nodes: detail?.nodes ?? [],
        providerEvents,
        knownPaths: detail?.knownPaths ?? [],
        selectedNodeId,
        filter: logFilter,
        showSystem,
        waitingNodeId,
      }),
    [
      messages,
      detail?.events,
      detail?.nodes,
      detail?.knownPaths,
      providerEvents,
      selectedNodeId,
      logFilter,
      showSystem,
      waitingNodeId,
    ]
  );

  // Follow intent belongs to user navigation, not post-render geometry. Content
  // growth can make a pinned viewport look detached before an effect measures it.
  const lastBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  const pendingNodeIdRef = useRef<string | null>(null);

  const finishNodeReveal = useCallback((nodeId: string): void => {
    if (pendingNodeIdRef.current !== nodeId) return;
    pendingNodeIdRef.current = null;
    lastBottomRef.current = false;
    setAtBottom(false);
  }, []);

  // Bind the observer to the conditional content node so it survives loading and
  // Log remounts. A Graph-selected node takes precedence over the mount's normal
  // tail position and keeps follow disabled until its reveal settles.
  const contentRef = useCallback(
    (node: HTMLDivElement | null): (() => void) | undefined => {
      if (node === null) return undefined;

      const pendingNodeId = pendingNodeIdRef.current;
      const followTail = pendingNodeId === null;
      lastBottomRef.current = followTail;
      setAtBottom(followTail);

      const observer = new ResizeObserver(() => {
        if (!lastBottomRef.current) return;
        const el = scrollRef.current;
        if (el !== null) el.scrollTop = el.scrollHeight;
      });
      observer.observe(node);

      if (pendingNodeId !== null) {
        requestAnimationFrame(() => {
          if (pendingNodeIdRef.current !== pendingNodeId) return;
          if (!scrollToNode(pendingNodeId)) finishNodeReveal(pendingNodeId);
        });
      }

      return () => {
        observer.disconnect();
      };
    },
    [finishNodeReveal, scrollToNode]
  );

  const handleScroll = useCallback((): void => {
    if (pendingNodeIdRef.current !== null) return;
    const el = scrollRef.current;
    if (el === null) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    lastBottomRef.current = nearBottom;
    setAtBottom(nearBottom);
  }, []);

  const handleScrollEnd = useCallback((): void => {
    const pendingNodeId = pendingNodeIdRef.current;
    if (pendingNodeId !== null) finishNodeReveal(pendingNodeId);
  }, [finishNodeReveal]);

  const scrollToBottom = useCallback((): void => {
    const el = scrollRef.current;
    if (el === null) return;
    pendingNodeIdRef.current = null;
    lastBottomRef.current = true;
    setAtBottom(true);
    el.scrollTop = el.scrollHeight;
  }, []);

  // Keymap bindings: hoisted above early returns so the hook order is stable
  // across all render paths (loading, error, ready).
  const detailStatus = detail?.run.status ?? null;
  const isPaused = detailStatus === 'paused';
  const goBack = useCallback((): void => {
    if (projectId !== undefined) navigate(projectPath(projectId));
    else navigate('/console');
  }, [navigate, projectId]);
  const selectView = useCallback(
    (next: DetailView): void => select(next, selectedNodeId),
    [select, selectedNodeId]
  );
  const cycleLogFilter = useCallback((): void => {
    setLogFilter(v => {
      const next = LOG_FILTERS[(LOG_FILTERS.indexOf(v) + 1) % LOG_FILTERS.length];
      writeLogFilter(next);
      return next;
    });
  }, []);
  const toggleSystem = useCallback((): void => {
    setShowSystem(v => {
      const next = !v;
      writeToggle(TOGGLE_KEYS.system, next);
      return next;
    });
  }, []);
  useRunDetailKeymap({
    isPaused,
    goBack,
    selectView,
    cycleLogFilter,
    toggleSystem,
  });

  if (runId === undefined) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        Invalid run URL.
      </div>
    );
  }

  if (detailError !== undefined) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
        <p className="text-sm text-text-primary">Could not load run.</p>
        <p className="font-mono text-console-11 text-text-tertiary">{detailError.message}</p>
      </div>
    );
  }

  if (detail === undefined || detail === null) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        Loading run…
      </div>
    );
  }

  const { run, nodes } = detail;

  const toolbar = (
    <StreamToolbar
      view={view}
      onChangeView={selectView}
      logFilter={logFilter}
      onChangeLogFilter={next => {
        setLogFilter(next);
        writeLogFilter(next);
      }}
      showFullPaths={showFullPaths}
      onToggleFullPaths={next => {
        setShowFullPaths(next);
        writeToggle(TOGGLE_KEYS.fullPaths, next);
      }}
      showSystem={showSystem}
      onToggleSystem={next => {
        setShowSystem(next);
        writeToggle(TOGGLE_KEYS.system, next);
      }}
      toolCallCount={log.toolCallCount}
      messageCount={log.messageCount}
      artifactCount={artifactFiles?.length ?? null}
      nodeOptions={nodeOptions}
      selectedNodeId={selectedNodeId}
      onSelectNode={next => select(view, next)}
    />
  );

  const content = {
    log: (
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          onScrollEnd={handleScrollEnd}
          className="h-full overflow-y-auto"
        >
          <div ref={contentRef} className="w-full px-6">
            <div className="sticky top-0 z-10 -mx-6 bg-surface px-6">{toolbar}</div>

            <div className="py-4">
              <RunStartedLine run={run} />

              <div className="mt-2">
                <RunStream
                  entries={log.entries}
                  filter={logFilter}
                  showSystem={showSystem}
                  fullPaths={showFullPaths}
                  knownPaths={detail.knownPaths}
                  live={
                    stuck === undefined && (run.status === 'running' || run.status === 'paused')
                  }
                />
              </div>

              <RunFinishedLine run={run} />

              {stuck === undefined ? (
                <>
                  <ApprovalGate run={run} />
                  <AttentionGate run={run} />
                  <SubRunsGate run={run} />
                </>
              ) : null}
            </div>
          </div>
        </div>
        <JumpToBottom visible={!atBottom} onClick={scrollToBottom} />
      </div>
    ),
    graph: (
      <>
        <div className="px-6">{toolbar}</div>
        <RunGraphView
          run={run}
          nodes={nodes}
          projectId={projectId}
          project={project}
          projectError={projectError}
          selectedNodeId={selectedNodeId}
          onNodeSelect={(nodeId): void => {
            pendingNodeIdRef.current = nodeId;
            select('log', nodeId);
          }}
        />
      </>
    ),
    artifacts: (
      <>
        <div className="px-6">{toolbar}</div>
        <ArtifactPanel runId={runId} />
      </>
    ),
  } satisfies Record<DetailView, ReactElement>;

  return (
    <StreamContextProvider value={{ runStartedAt: run.startedAt }}>
      <section className="flex h-full flex-col">
        <RunDetailHeader
          run={run}
          stuck={stuck}
          projectId={projectId}
          projectName={project?.name ?? detail.run.projectName ?? 'All runs'}
        />

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{content[view]}</div>

        {stuck === undefined ? (
          <RunActionBar run={run} />
        ) : (
          <div className="sticky bottom-0 border-t border-border bg-surface px-7.5 py-3.5">
            <StuckRunActions stuck={stuck} />
          </div>
        )}
      </section>
    </StreamContextProvider>
  );
}
