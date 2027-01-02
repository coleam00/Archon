import { useEffect, useState, type ReactElement } from 'react';
import { useEntity } from '../store/cache';
import { K } from '../store/keys';
import * as skill from '../skills';
import { HttpError } from '../lib/http';
import type { ArtifactFile, RunArtifacts } from '../skills/runs';
import { ArtifactViewer } from './ArtifactViewer';

interface ArtifactPanelProps {
  runId: string;
}

/**
 * Full-width artifact browser: sidebar of files on the left, rendered file
 * on the right. Sourced from `/api/runs/:runId/artifacts` (walks the on-disk
 * artifact dir) rather than `workflow_artifact` events — bash/script nodes
 * typically write straight to $ARTIFACTS_DIR without emitting an event.
 */
export function ArtifactPanel({ runId }: ArtifactPanelProps): ReactElement {
  const {
    data: artifacts,
    error: listError,
    loading,
  } = useEntity<RunArtifacts>(K.artifacts(runId), () => skill.listRunArtifacts(runId));
  const files = artifacts?.files;

  const [selected, setSelected] = useState<string | null>(null);

  // Auto-select the first file once the list arrives (or when the run changes).
  useEffect(() => {
    if (files !== undefined && files.length > 0 && selected === null) {
      setSelected(files[0].path);
    }
  }, [files, selected]);

  if (loading) {
    return <div className="p-6 text-console-12 text-text-tertiary">Loading artifacts…</div>;
  }
  if (listError !== undefined) {
    // A 404 means the server could not resolve WHERE this run's output lives
    // (or the run is gone) — an error state, deliberately distinct from the
    // empty-list case below, which means "resolved fine, produced nothing".
    // The route used to return an empty 200 for both, making them
    // indistinguishable (#2200).
    if (listError instanceof HttpError && listError.status === 404) {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <div className="max-w-md text-center text-console-13 text-text-tertiary">
            <p className="text-error">Artifacts unavailable for this run.</p>
            <p className="mt-2">
              Archon could not resolve where this run&apos;s output was written — the run record may
              have been deleted, or its project may no longer be registered.
            </p>
            <p className="mt-2 font-mono text-console-11">
              This is not the same as &ldquo;the run produced nothing&rdquo;.
            </p>
          </div>
        </div>
      );
    }
    return (
      <div className="p-6 font-mono text-console-12 text-error">
        Could not list artifacts: {listError.message}
      </div>
    );
  }
  if (artifacts === undefined || (artifacts.files.length === 0 && !artifacts.unreadable.length)) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="text-center text-console-13 text-text-tertiary">
          <p>No artifacts written to disk for this run.</p>
          <p className="mt-2 font-mono text-console-11">
            Workflows that emit reports or plans write them to{' '}
            <code className="rounded bg-surface-inset px-1">$ARTIFACTS_DIR</code>.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <UnreadableNotice paths={artifacts.unreadable} />
      {artifacts.files.length > 0 ? (
        <div className="flex min-h-0 w-full flex-1">
          <ArtifactSidebar files={artifacts.files} selected={selected} onSelect={setSelected} />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {selected !== null ? (
              <ArtifactViewer runId={runId} path={selected} />
            ) : (
              <div className="flex h-full items-center justify-center text-console-12 text-text-tertiary">
                Pick a file from the left.
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Names what the server could not read, so a partial list is not taken for the whole. */
function UnreadableNotice({ paths }: { paths: string[] }): ReactElement | null {
  if (paths.length === 0) return null;
  return (
    <div
      role="status"
      className="max-h-40 shrink-0 overflow-y-auto border-b border-warning/30 bg-warning/[0.06] px-6 py-2 text-console-12 text-warning"
    >
      <p>Archon could not read these, so the list is not complete:</p>
      <ul className="font-mono text-console-11">
        {paths.map(path => (
          <li key={path}>{path === '' ? '$ARTIFACTS_DIR' : path}</li>
        ))}
      </ul>
    </div>
  );
}

interface SidebarProps {
  files: ArtifactFile[];
  selected: string | null;
  onSelect: (path: string) => void;
}

function ArtifactSidebar({ files, selected, onSelect }: SidebarProps): ReactElement {
  return (
    <nav
      aria-label="Artifacts"
      className="flex h-full w-65 shrink-0 flex-col overflow-y-auto border-r border-border bg-surface-inset"
    >
      <header className="sticky top-0 z-10 border-b border-border bg-surface-inset px-3 py-2 text-console-10 font-semibold uppercase tracking-console-label text-text-tertiary">
        Files · {files.length.toString()}
      </header>
      <ul className="flex flex-col gap-px p-2">
        {files.map(f => {
          const isSelected = selected === f.path;
          const basename = f.path.split('/').pop() ?? f.path;
          const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : null;
          return (
            <li key={f.path}>
              <button
                type="button"
                onClick={() => {
                  onSelect(f.path);
                }}
                aria-pressed={isSelected}
                className={`group flex w-full flex-col gap-0.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
                  isSelected ? 'bg-surface-elevated' : 'hover:bg-surface-hover'
                }`}
              >
                <span
                  className={`truncate font-mono text-console-12 ${
                    isSelected ? 'text-text-primary' : 'text-text-secondary'
                  }`}
                >
                  {basename}
                </span>
                <span className="flex items-center justify-between gap-2 font-mono text-console-10 text-text-tertiary">
                  <span className="truncate">{dir ?? '·'}</span>
                  <span className="shrink-0 tabular-nums">{formatSize(f.size)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes.toString()} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
