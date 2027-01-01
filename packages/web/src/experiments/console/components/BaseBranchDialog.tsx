import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import * as skill from '../skills';
import type { ProjectConfig } from '../skills/projects';
import { invalidate, useEntity } from '../store/cache';
import { K } from '../store/keys';
import { errorDetail } from '../lib/http';
import { useMayAdminister } from '../lib/use-may-administer';
import type { Project } from '../primitives/project';
import { AdminOnlyNote } from './AdminOnlyNote';

interface BaseBranchDialogProps {
  /** The project whose branch is edited; undefined while the dialog is closed. */
  project: Project | undefined;
  onClose: () => void;
}

type SaveState =
  | { kind: 'idle' | 'saving' | 'saved' }
  | { kind: 'unchecked'; message: string }
  | { kind: 'refused'; message: string };

/**
 * The branch a project's new worktrees start from: the one in effect as the server answers it,
 * and the one saved with the project. The server alone knows which setting wins and which
 * branches are valid, so nothing here works out either.
 */
export function BaseBranchDialog({ project, onClose }: BaseBranchDialogProps): ReactElement | null {
  const open = project !== undefined;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return (): void => {
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  if (project === undefined) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Base branch of ${project.name}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[6px]"
      onMouseDown={onClose}
    >
      <div
        onMouseDown={e => {
          e.stopPropagation();
        }}
        className="relative w-full max-w-140 overflow-hidden rounded-2xl border border-border-bright bg-surface-elevated p-5.5 text-text-primary shadow-[0_30px_80px_-24px_rgba(0,0,0,0.8)]"
      >
        <span aria-hidden className="brand-bar absolute left-0 right-0 top-0 h-0.5 opacity-90" />
        <header className="mb-4.5 flex items-start justify-between gap-4">
          <div>
            <h2 className="text-console-18 font-extrabold tracking-console-tight text-text-primary">
              Base branch
            </h2>
            <p className="mt-1 text-console-13 leading-relaxed text-text-tertiary">
              The branch new worktrees start from, unless a run is started from another one.
            </p>
          </div>
          <span className="shrink-0 truncate pt-1 font-mono text-console-12 text-text-tertiary">
            {project.name}
          </span>
        </header>
        <BranchInEffect projectId={project.id} />
        <SavedBranch project={project} />
        <div className="mt-5.5 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-border-bright bg-transparent px-4.5 py-2.5 text-console-13 font-semibold text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function BranchInEffect({ projectId }: { projectId: string }): ReactElement {
  const { data, error } = useEntity(
    K.projectConfig(projectId),
    () => skill.getProjectConfig(projectId),
    { revalidateOnSubscribe: true }
  );
  return (
    <section aria-label="In effect" className="mb-4.5 text-console-13 leading-relaxed">
      <h3 className="mb-1 font-semibold text-text-secondary">In effect</h3>
      {error !== undefined ? (
        <p className="text-error [overflow-wrap:anywhere]">
          The branch in effect is not known: {errorDetail(error)}
        </p>
      ) : data === undefined ? (
        <p className="text-text-tertiary">Loading…</p>
      ) : (
        <InEffect base={data.baseBranch} />
      )}
    </section>
  );
}

function InEffect({ base }: { base: ProjectConfig['baseBranch'] }): ReactElement {
  if (base === undefined)
    return (
      <p className="text-text-tertiary">
        The remote&apos;s default branch. With no remote, the branch checked out in the
        project&apos;s checkout.
      </p>
    );
  return (
    <>
      <p className="font-mono text-text-primary [overflow-wrap:anywhere]">{base.branch}</p>
      <p className="text-text-tertiary">
        {base.source === 'worktree_config' ? (
          <>
            From <code>worktree.baseBranch</code> in the repository&apos;s{' '}
            <code>.archon/config.yaml</code>. It wins over the branch saved here.
          </>
        ) : (
          'The branch saved here.'
        )}
      </p>
    </>
  );
}

function SavedBranch({ project }: { project: Project }): ReactElement {
  const { may, note } = useMayAdminister("change a project's base branch");
  // Null until the operator types, so a branch saved elsewhere shows once the list is read again.
  const [draft, setDraft] = useState<string | null>(null);
  const [state, setState] = useState<SaveState>({ kind: 'idle' });

  useEffect(() => {
    invalidate(K.projects);
  }, []);

  const value = draft ?? project.defaultBranch ?? '';

  const save = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const branch = value.trim();
    setDraft(branch);
    setState({ kind: 'saving' });
    try {
      const { baseBranchUnchecked } = await skill.setProjectBaseBranch(project.id, branch || null);
      invalidate(K.projects);
      invalidate(K.project(project.id));
      setState(
        baseBranchUnchecked
          ? { kind: 'unchecked', message: baseBranchUnchecked.message }
          : { kind: 'saved' }
      );
    } catch (err: unknown) {
      setState({ kind: 'refused', message: errorDetail(err) });
    }
  };

  if (!may)
    return (
      <section aria-label="Saved branch" className="text-console-13">
        <h3 className="mb-1 font-semibold text-text-secondary">Saved branch</h3>
        <p className="mb-3 font-mono text-text-primary [overflow-wrap:anywhere]">
          {project.defaultBranch ?? 'None'}
        </p>
        <AdminOnlyNote note={note} />
      </section>
    );

  return (
    <form
      onSubmit={e => {
        void save(e);
      }}
      className="text-console-13"
    >
      <label className="block font-semibold text-text-secondary">
        Saved branch
        <span className="mt-2 flex items-center gap-2.25">
          <input
            aria-label="Saved branch"
            value={value}
            onChange={e => {
              setDraft(e.target.value);
              setState({ kind: 'idle' });
            }}
            disabled={state.kind === 'saving'}
            autoFocus
            spellCheck={false}
            className="min-w-0 flex-1 rounded-lg border border-border-bright bg-surface px-2.75 py-2.25 font-mono text-text-primary focus:border-accent-bright/50 focus:outline-none"
          />
          <button
            type="submit"
            disabled={state.kind === 'saving'}
            className="brand-bar rounded-lg px-3.5 py-2.25 font-bold text-white transition-all hover:brightness-110 disabled:opacity-40"
          >
            {state.kind === 'saving' ? 'Saving…' : 'Save'}
          </button>
        </span>
      </label>
      <p className="mt-1.5 text-console-12 text-text-tertiary">
        Save it empty to follow the remote&apos;s default branch.
      </p>
      <SaveOutcome state={state} />
    </form>
  );
}

function SaveOutcome({ state }: { state: SaveState }): ReactElement | null {
  switch (state.kind) {
    case 'idle':
    case 'saving':
      return null;
    case 'saved':
      return (
        <p role="status" className="mt-3 text-success">
          Saved.
        </p>
      );
    case 'unchecked':
      return (
        <p role="status" className="mt-3 text-warning [overflow-wrap:anywhere]">
          {state.message}
        </p>
      );
    case 'refused':
      return (
        <p role="alert" className="mt-3 text-error [overflow-wrap:anywhere]">
          {state.message}
        </p>
      );
  }
}
