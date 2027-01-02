import { useWithQuietElsewhere } from '../lib/use-quiet-sub-runs';
import { useStuckRun } from '../lib/use-stuck-run';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useKeymap, type Binding } from '../lib/keymap';
import { useRunDetailSelection } from '../lib/use-run-detail-selection';
import { RunDetailHeader } from '../components/RunDetailHeader';
import { RunStream } from '../components/RunStream';
import { RunPageActions } from '../components/RunPageActions';
import { StreamToolbar, type DetailView } from '../components/StreamToolbar';
import { AnsweredRunNotice } from '../components/AnsweredRunNotice';
import { AttentionAnswerPanel } from '../components/AttentionAnswerPanel';
import { StepSubRuns } from '../components/StepSubRuns';
import { SubRunsBlock } from '../components/SubRunsBlock';
import { RunGraphPanel } from '../components/RunGraphPanel';
import { ReadFailure } from '../components/ReadFailure';
import { ArtifactPanel } from '../components/ArtifactPanel';
import { RunStartedLine, RunFinishedLine } from '../components/RunLifecycle';
import { StreamContextProvider } from '../lib/stream-context';
import { useRunStreamSSE } from '../lib/sse';
import { providerEventStore, useRunProviderEvents } from '../lib/provider-events';
import { useBrowserPreference } from '../lib/browser-preference';
import { buildRunLog, LOG_FILTERS, type RunLog } from '../lib/run-log';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import {
  hasEnded,
  projectPath,
  runMessageConversationId,
  type WaitingStep,
} from '../primitives/run';
import { isRunLive } from '../lib/run-status';
import { foldNodeRuns } from '../primitives/event';
import { isWithin } from '../lib/loop-rounds';
import type { Message } from '../primitives/message';
import type { Project } from '../primitives/project';
import type { RunArtifacts } from '../skills/runs';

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
 * `buildRunLog` (lib/run-log.ts) builds the log from all three. A run paused at an
 * attention wait renders its answer panel at the bottom of the stream so the user can
 * answer it in place.
 *
 * Updates flow through SSE (lib/sse.ts) with a 30s safety-net refetch
 * for runs that are still running/paused or have a sub-run that has not ended, and for a failed run
 * while something does its work again.
 */
const TOGGLE_KEYS = {
  system: 'archon.console.showSystem',
  fullPaths: 'archon.console.showFullPaths',
} as const;
/** The stored values of a toggle: on and off. */
const TOGGLE = ['1', '0'] as const;
const LOG_FILTER_KEY = 'archon.console.logFilter';

const NEAR_BOTTOM_PX = 120;

/** One array while the run is not read, so that nothing built from it is built again. */
const NO_ROUNDS: RunDetailView['loopRounds'] = [];

interface RunDetailKeymap {
  goBack: () => void;
  selectView: (next: DetailView) => void;
  cycleLogFilter: () => void;
  toggleSystem: () => void;
}

function useRunDetailKeymap({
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
      { keys: ['Escape'], label: 'Back to runs', run: goBack },
      { keys: ['h'], label: 'Back to runs', run: goBack },
    ],
    [goBack, selectView, cycleLogFilter, toggleSystem]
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
  const detailRead = useEntity<RunDetailView | null>(
    runId !== undefined ? K.run(runId) : 'noop:no-run-id',
    () => (runId !== undefined ? skill.getRun(runId) : Promise.resolve(null))
  );
  const withQuiet = useWithQuietElsewhere();
  const read = detailRead.data;
  const detail = read ? { ...read, run: withQuiet(read.run) } : read;
  const projectId = detail?.run.projectId ?? undefined;
  const projectRead = useEntity<Project | null>(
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
  // it stops the moment the run hits a terminal state. A failed run's page keeps it
  // while something does its work again (`repair`): the repairing run's events do not name
  // this run, so nothing else would bring Resume back once that run fails or is cancelled,
  // or what waits is withdrawn, or say that nothing is left to do once it completes. A run can
  // also end before a sub-run it could not stop, whose status the page shows.
  const status = detail?.run.status;
  const live =
    status === 'running' ||
    status === 'paused' ||
    Boolean(detail?.run.repair) ||
    (detail?.subRuns?.some(subRun => !hasEnded(subRun.status)) ?? false);
  useEffect(() => {
    if (runId === undefined) return;
    if (!live) return;
    const id = setInterval(() => {
      invalidate(K.run(runId));
      invalidate(K.attention);
      if (conversationPlatformId !== null) {
        invalidate(K.messages(conversationPlatformId));
      }
      providerEventStore.catchUp(runId);
    }, 30000);
    return (): void => {
      clearInterval(id);
    };
  }, [runId, live, conversationPlatformId]);

  // Surface the artifact count on the tab even when the user hasn't visited
  // the panel yet. Cheap call — the server walks one directory.
  const { data: artifacts } = useEntity<RunArtifacts>(
    runId !== undefined ? K.artifacts(runId) : 'noop:no-run-id',
    () =>
      runId !== undefined
        ? skill.listRunArtifacts(runId)
        : Promise.resolve({ files: [], unreadable: [] })
  );

  const stuck = useStuckRun(detail?.run);

  return { detail, detailRead, projectId, projectRead, messages, artifacts, stuck };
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

/** The sub-runs no step of the log shows, or, for null, that the server could not read any. */
function OtherSubRuns({
  subRuns,
  projectId,
}: {
  subRuns: RunLog['otherSubRuns'];
  projectId: string | null;
}): ReactElement | null {
  if (subRuns === null)
    return (
      <p className="py-2 text-console-12 text-warning">
        The sub-runs of this run could not be read.
      </p>
    );
  if (subRuns.length === 0) return null;
  return (
    <section className="py-2">
      <h2 className="text-console-12 font-semibold text-text-primary">Other sub-runs</h2>
      <StepSubRuns subRuns={subRuns} projectId={projectId} />
    </section>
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

/** Where a paused run waits; null for a run that does not. */
function waitingStepOf(run: RunDetailView['run'] | undefined): WaitingStep | null {
  return run?.status === 'paused' ? (run.wait ?? null) : null;
}

/** Whether the run has ended; false until its detail is read. */
function endedOf(run: RunDetailView['run'] | undefined): boolean {
  return run !== undefined && hasEnded(run.status);
}

export function RunDetailPage(): ReactElement {
  const { runId } = useParams<{ projectId: string; runId: string }>();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [logFilter, setLogFilter] = useBrowserPreference(LOG_FILTER_KEY, LOG_FILTERS, 'all');
  const [systemChoice, setSystemChoice] = useBrowserPreference(TOGGLE_KEYS.system, TOGGLE, '0');
  const showSystem = systemChoice === '1';
  const [pathsChoice, setPathsChoice] = useBrowserPreference(TOGGLE_KEYS.fullPaths, TOGGLE, '0');
  const showFullPaths = pathsChoice === '1';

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

  const { detail, detailRead, projectId, projectRead, messages, artifacts, stuck } =
    useRunDetailData(runId);
  const { error: detailError, refetch: retryRun } = detailRead;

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

  const loopRounds = detail?.loopRounds ?? NO_ROUNDS;
  const { view, selectedNodeId, round, select } = useRunDetailSelection(
    nodeOptions,
    loopRounds,
    detail !== undefined && detail !== null
  );

  // One build feeds both the stream and the toolbar counts, so they cannot disagree.
  const waitingStep = waitingStepOf(detail?.run);
  const ended = endedOf(detail?.run);
  const log = useMemo(
    () =>
      buildRunLog({
        messages: messages ?? [],
        events: detail?.events ?? [],
        nodes: detail?.nodes ?? [],
        loopRounds,
        round,
        subRuns: detail?.subRuns ?? null,
        providerEvents,
        knownPaths: detail?.knownPaths ?? [],
        selectedNodeId,
        filter: logFilter,
        showSystem,
        waitingNodeId: waitingStep?.nodeId ?? null,
        ended,
      }),
    [
      messages,
      detail?.events,
      detail?.nodes,
      detail?.subRuns,
      detail?.knownPaths,
      loopRounds,
      round,
      providerEvents,
      selectedNodeId,
      logFilter,
      showSystem,
      waitingStep,
      ended,
    ]
  );

  // With a round chosen the log has only its steps, so the filter offers no others.
  const shownNodes = useMemo(
    () =>
      round === null
        ? nodeOptions
        : nodeOptions.filter(option =>
            loopRounds.some(
              r => isWithin(r.loop_group_path, round) && r.nodes.some(n => n.node_id === option.id)
            )
          ),
    [nodeOptions, loopRounds, round]
  );

  // Kept here, so that the graph opens as it was left after a look at another tab.
  const [openBoxes, setOpenBoxes] = useState<ReadonlyMap<string, boolean>>(new Map());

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
  const goBack = useCallback((): void => {
    if (projectId !== undefined) navigate(projectPath(projectId));
    else navigate('/console');
  }, [navigate, projectId]);
  const selectView = useCallback((next: DetailView): void => select({ view: next }), [select]);
  const cycleLogFilter = useCallback((): void => {
    setLogFilter(LOG_FILTERS[(LOG_FILTERS.indexOf(logFilter) + 1) % LOG_FILTERS.length]);
  }, [logFilter, setLogFilter]);
  const toggleSystem = useCallback((): void => {
    setSystemChoice(showSystem ? '0' : '1');
  }, [showSystem, setSystemChoice]);
  useRunDetailKeymap({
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

  const readFailure = detailError && (
    <ReadFailure retry={retryRun}>Could not load run. {detailError.message}</ReadFailure>
  );

  if (detail === undefined || detail === null) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-tertiary">
        {readFailure ?? 'Loading run…'}
      </div>
    );
  }

  const { run, nodes } = detail;

  const toolbar = (
    <StreamToolbar
      view={view}
      onChangeView={selectView}
      logFilter={logFilter}
      onChangeLogFilter={setLogFilter}
      showFullPaths={showFullPaths}
      onToggleFullPaths={next => {
        setPathsChoice(next ? '1' : '0');
      }}
      showSystem={showSystem}
      onToggleSystem={next => {
        setSystemChoice(next ? '1' : '0');
      }}
      toolCallCount={log.toolCallCount}
      messageCount={log.messageCount}
      artifactCount={artifacts?.files.length ?? null}
      nodeOptions={shownNodes}
      selectedNodeId={selectedNodeId}
      onSelectNode={node => select({ node })}
      round={round}
      onClearRound={() => select({ round: null })}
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
                  projectId={run.projectId}
                  live={
                    stuck === undefined && (run.status === 'running' || run.status === 'paused')
                  }
                />
              </div>

              <OtherSubRuns subRuns={log.otherSubRuns} projectId={run.projectId} />

              <RunFinishedLine run={run} />

              {stuck === undefined ? (
                <>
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
        {projectId === undefined ? (
          // The server resolves a run's workflow through its project, so there is no graph to ask for.
          <div className="p-6 text-console-12 text-text-tertiary">
            This run has no project. Its logs and artifacts are available in the other views.
          </div>
        ) : (
          <RunGraphPanel
            runId={runId}
            knownPaths={detail.knownPaths}
            nodes={nodes}
            loopRounds={loopRounds}
            round={round}
            onRoundChange={next => select({ round: next, node: null })}
            waitingStep={waitingStep}
            ended={ended}
            openBoxes={openBoxes}
            onToggleBox={(key, open) => setOpenBoxes(boxes => new Map(boxes).set(key, open))}
            live={isRunLive(run)}
            selectedNodeId={selectedNodeId}
            onNodeSelect={(nodeId, inRound): void => {
              pendingNodeIdRef.current = nodeId;
              select({ view: 'log', node: nodeId, round: inRound });
            }}
          />
        )}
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
        {readFailure}
        <RunDetailHeader
          run={run}
          stuck={stuck}
          projectId={projectId}
          projectName={projectRead.data?.name ?? detail.run.projectName ?? 'All runs'}
        />

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{content[view]}</div>

        {stuck === undefined ? <AnsweredRunNotice run={run} className="mx-7.5 mb-3" /> : null}
        <RunPageActions key={run.id} run={run} stuck={stuck} />
      </section>
    </StreamContextProvider>
  );
}
