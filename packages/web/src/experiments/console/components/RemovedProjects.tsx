import type { ReactElement } from 'react';
import type { RemovedProject } from '../skills/projects';

/** What each removal left on disk, until dismissed. The project's row, which named it, is gone. */
export function RemovedProjects({
  removals,
  onDismiss,
}: {
  removals: readonly RemovedProject[];
  onDismiss: (projectId: string) => void;
}): ReactElement | null {
  if (removals.length === 0) return null;
  return (
    <ul
      role="status"
      className="flex max-h-[40%] shrink-0 flex-col gap-3 overflow-y-auto border-b border-border-bright bg-surface-elevated px-4 py-3 text-console-13 text-text-secondary"
    >
      {removals.map(({ removed, keptCheckout, keptStorage, keptWorktrees }) => (
        <li key={removed.id} className="flex items-start gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="font-semibold text-text-primary">Removed {removed.name}</p>
            {keptWorktrees !== undefined ? (
              <>
                <KeptPaths label="Worktree folders kept" paths={keptWorktrees.paths} />
                <p>{keptWorktrees.reason}</p>
              </>
            ) : null}
            {keptCheckout !== undefined ? (
              <KeptPaths label="Checkout kept" paths={[keptCheckout]} />
            ) : null}
            {keptStorage !== undefined ? (
              <KeptPaths label="Logs, artifacts and state kept" paths={[keptStorage]} />
            ) : null}
          </div>
          <button
            type="button"
            onClick={() => {
              onDismiss(removed.id);
            }}
            className="rounded border border-border px-2 py-0.5 text-console-11 text-text-tertiary hover:border-border-bright hover:bg-surface-hover hover:text-text-primary"
          >
            Dismiss
          </button>
        </li>
      ))}
    </ul>
  );
}

function KeptPaths({ label, paths }: { label: string; paths: readonly string[] }): ReactElement {
  return (
    <p>
      {label}:
      {paths.map(path => (
        <span
          key={path}
          className="block font-mono text-console-12 text-text-primary [overflow-wrap:anywhere]"
        >
          {path}
        </span>
      ))}
    </p>
  );
}
