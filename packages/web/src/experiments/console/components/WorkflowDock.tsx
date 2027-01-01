import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { useEntity } from '../store/cache';
import { ALL_SCOPE, K } from '../store/keys';
import * as skill from '../skills';
import { runDetailPath, type Run } from '../primitives/run';
import { useWithQuietElsewhere } from '../lib/use-quiet-sub-runs';
import { statusDotClass, runStatusLabel, runTone } from '../lib/run-status';
import { shortRunId, formatElapsed, elapsedSince } from '../lib/format';
import { RunOutcomeBadge } from './RunOutcomeBadge';
import { nodeLabel } from '../lib/run-view';

interface WorkflowDockProps {
  /** Left out, the tray holds every project's runs and names the project of each. */
  projectId?: string;
}

/**
 * Pinned tray of the in-progress workflow runs of the chat's scope, docked below the chat
 * stream (above the composer) so it persists while messages scroll.
 *
 * Active runs follow a 1-vs-N collapse:
 *
 *   0 active  → hidden
 *   1 active  → the richer single card directly
 *   2+        → collapsed "Active workflows (N) ▸"; the chevron expands. "Active", as
 *               in the runs feed, because the tray also holds runs paused at a wait.
 *
 * Live via the dashboard SSE (which invalidates every run list).
 */
export function WorkflowDock({ projectId }: WorkflowDockProps): ReactElement | null {
  const [expanded, setExpanded] = useState(false);

  const { data } = useEntity(K.activeRuns(projectId ?? ALL_SCOPE), () =>
    skill.listActiveRuns(projectId)
  );

  const withQuiet = useWithQuietElsewhere();
  const active = (data?.runs ?? []).map(withQuiet);
  if (active.length === 0) return null;

  const single = active.length === 1;
  const showCards = single || expanded;

  return (
    <div className="max-h-[55vh] shrink-0 overflow-y-auto border-t border-border bg-surface-inset/60 px-6 py-2">
      {!single ? (
        <button
          type="button"
          onClick={() => {
            setExpanded(v => !v);
          }}
          className="mb-1.5 flex w-full items-center gap-2 text-left"
        >
          <span aria-hidden className="font-mono text-console-10 text-text-tertiary">
            {expanded ? '▾' : '▸'}
          </span>
          <span className="text-console-10 font-semibold uppercase tracking-console-label-wide text-text-secondary">
            Active workflows
          </span>
          <span className="font-mono text-console-11 tabular-nums text-text-tertiary">
            {active.length.toString()}
          </span>
          {!expanded ? (
            <span className="ml-auto flex items-center gap-1.5">
              {active.slice(0, 5).map(r => (
                <span
                  key={r.id}
                  aria-hidden
                  className={`h-2 w-2 rounded-full ${statusDotClass[runTone(r)]}`}
                />
              ))}
            </span>
          ) : null}
        </button>
      ) : null}

      {showCards ? (
        <div className="flex flex-col gap-1.5">
          {active.map(run => (
            <DockCard key={run.id} run={run} showProject={projectId === undefined} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Plain running run — links to the run-detail logs. */
function DockCard({ run, showProject }: { run: Run; showProject: boolean }): ReactElement {
  const navigate = useNavigate();
  const elapsed = formatElapsed(elapsedSince(run.startedAt));
  const activeNodes = run.activeNodes;

  return (
    <button
      type="button"
      onClick={() => {
        navigate(runDetailPath(run));
      }}
      title="Open run logs"
      className="flex items-center gap-3 rounded border border-border bg-surface px-3 py-2 text-left transition-colors hover:border-border-bright hover:bg-surface-hover"
    >
      <span
        aria-hidden
        className={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass[runTone(run)]}`}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-console-13 font-medium text-text-primary">
            {run.workflow}
          </span>
          <span className="font-mono text-console-10 text-text-tertiary">{shortRunId(run.id)}</span>
          {showProject && run.projectName !== null ? (
            <span className="truncate text-console-11 text-text-tertiary">{run.projectName}</span>
          ) : null}
        </span>
        <span className="mt-0.5 flex items-center gap-2 font-mono text-console-11 text-text-tertiary">
          <span className="text-text-secondary">{runStatusLabel(run)}</span>
          <RunOutcomeBadge outcome={run.outcome} />
          {activeNodes.length > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span className="truncate">
                {activeNodes.length === 1 ? 'node' : 'nodes'}:{' '}
                {activeNodes.map(nodeId => nodeLabel(run, nodeId)).join(', ')}
              </span>
            </>
          ) : null}
        </span>
      </span>
      <span className="shrink-0 font-mono text-console-11 tabular-nums text-text-tertiary">
        {elapsed}
      </span>
      <span aria-hidden className="shrink-0 font-mono text-console-11 text-text-tertiary">
        ↗
      </span>
    </button>
  );
}
