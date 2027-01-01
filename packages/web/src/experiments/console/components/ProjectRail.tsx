import { Fragment, useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import { NavLink, useNavigate, useLocation } from 'react-router';
import {
  ChartLine,
  Factory,
  Inbox,
  MessageSquare,
  Puzzle,
  Settings,
  type LucideIcon,
} from 'lucide-react';
import { SessionMenu } from '@/components/auth/SessionMenu';
import { ProjectRow } from './ProjectRow';
import { BaseBranchDialog } from './BaseBranchDialog';
import { EnvVarsDialog } from './EnvVarsDialog';
import { useEntity, invalidate } from '../store/cache';
import { K } from '../store/keys';
import { readPreference, writePreference } from '../lib/browser-preference';
import { useInstallAttention, waitingCount } from '../lib/pending-input';
import { forgeOverview, useProjectForge } from '../lib/project-forge';
import * as skill from '../skills';
import type { RemovedProject } from '../skills/projects';
import type { Project } from '../primitives/project';
import { projectPath } from '../primitives/run';
import { withBasePath } from '@/lib/base-path';

interface ProjectRailProps {
  onAddProject: () => void;
  /** Takes what a removal left on disk; the project's row is gone by then. */
  onProjectRemoved: (removed: RemovedProject) => void;
}

interface ProjectRemovalActions {
  remove: (projectId: string) => Promise<RemovedProject>;
  showRemoved: (removed: RemovedProject) => void;
  invalidateProjects: () => void;
  navigateToOverview: () => void;
}

export async function removeProjectFromRail(
  projectId: string,
  selectedProjectId: string | null,
  actions: ProjectRemovalActions
): Promise<void> {
  actions.showRemoved(await actions.remove(projectId));
  actions.invalidateProjects();
  if (selectedProjectId === projectId) actions.navigateToOverview();
}

interface ProjectRenameActions {
  rename: (projectId: string, name: string) => Promise<unknown>;
  invalidateProject: (projectId: string) => void;
}

export async function renameProjectInRail(
  projectId: string,
  name: string,
  actions: ProjectRenameActions
): Promise<void> {
  await actions.rename(projectId, name);
  actions.invalidateProject(projectId);
}

/** Extract the project id from /console/p/:id (and /console/p/:id/r/:runId). */
function extractProjectId(pathname: string): string | null {
  const m = /^\/console\/p\/([^/]+)/.exec(pathname);
  return m === null ? null : m[1];
}

/** Owner = the part of `owner/repo` before the first slash; bare names group under themselves. */
function ownerOf(name: string): string {
  const idx = name.indexOf('/');
  return idx === -1 ? name : name.slice(0, idx);
}

const RAIL_WIDTH_KEY = 'archon.console.railWidth';
const RAIL_MIN = 232;
const RAIL_MAX = 440;
const RAIL_DEFAULT = 280;

function readRailWidth(): number {
  const v = parseInt(readPreference(RAIL_WIDTH_KEY) ?? '', 10);
  return v >= RAIL_MIN && v <= RAIL_MAX ? v : RAIL_DEFAULT;
}

const RAIL_NAV_LINK_CLASS =
  'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-console-13 font-medium transition-colors hover:bg-surface-hover hover:text-text-primary';

/** A destination in the console navigation. */
function RailNavLink({
  to,
  icon: Icon,
  label,
  title,
  badge,
}: {
  to: string;
  icon: LucideIcon;
  label: string;
  title?: string;
  /** Optional pill after the label (rail-header "console" pill styling). */
  badge?: string;
}): ReactElement {
  return (
    <NavLink
      to={to}
      title={title}
      className={({ isActive }) =>
        `${RAIL_NAV_LINK_CLASS} ${isActive ? 'bg-surface-elevated text-text-primary' : 'text-text-secondary'}`
      }
    >
      <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate">{label}</span>
      {badge !== undefined ? (
        <span className="shrink-0 rounded-full border border-border px-2 py-0.5 font-mono text-console-10 uppercase tracking-widest text-text-tertiary">
          {badge}
        </span>
      ) : null}
    </NavLink>
  );
}

/**
 * The selected project's open issues and pull/merge requests, each linking to that list on its
 * forge. Only the project in view is read, so the rail never reads every project's forge.
 * A sibling of the row, not a child: the row is itself a button.
 */
export function RailForgeCounts({ projectId }: { projectId: string }): ReactElement | null {
  const stats = forgeOverview(useProjectForge(projectId).data)?.stats;
  const counts = [
    { noun: 'issues', stat: stats?.issues_open },
    { noun: 'PRs/MRs', stat: stats?.prs_open },
  ].flatMap(({ noun, stat }) => (stat === undefined ? [] : [{ noun, stat }]));
  if (counts.length === 0) return null;
  return (
    <div className="flex gap-3 px-2 pb-1.5 pl-9 font-mono text-console-11 text-text-tertiary">
      {counts.map(({ noun, stat }) => (
        <a
          key={noun}
          href={stat.url}
          target="_blank"
          rel="noreferrer"
          className="hover:text-text-primary"
        >
          {stat.count.toLocaleString('en-US')} {noun}
        </a>
      ))}
    </div>
  );
}

/**
 * The Needs you link with how many things wait: what the Needs you page lists, counted from
 * the same read by the same `waitingCount`.
 */
export function NeedsYouLink(): ReactElement {
  const { data } = useInstallAttention();
  const count = data === undefined ? 0 : waitingCount(data);
  return (
    <RailNavLink
      to="/console/needs-you"
      icon={Inbox}
      label="Needs you"
      badge={count === 0 ? undefined : String(count)}
    />
  );
}

/**
 * Left rail, design v2: header with count pill, filter input, projects
 * grouped by owner with hairline section labels, and a drag handle on the
 * right edge (232–440px, persisted).
 *
 * Note: ProjectRail mounts outside the inner `<Routes>` (sibling to the
 * <main> that hosts them), so `useParams()` returns `{}` here even on a
 * project URL. We extract the project id from the pathname directly.
 */
export function ProjectRail({ onAddProject, onProjectRemoved }: ProjectRailProps): ReactElement {
  const navigate = useNavigate();
  const location = useLocation();
  const scope = extractProjectId(location.pathname) ?? 'all';
  const [envProject, setEnvProject] = useState<Project | null>(null);
  // An id, not the row: the dialog reads the row as refetched after a save.
  const [branchProjectId, setBranchProjectId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [width, setWidth] = useState<number>(readRailWidth);
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;

  const { data: projects, error } = useEntity<Project[]>(K.projects, () => skill.listProjects());

  const branchProject = projects?.find(project => project.id === branchProjectId);
  const closeBaseBranch = useCallback((): void => {
    setBranchProjectId(null);
  }, []);

  const allSelected = scope === 'all';

  const removeProject = useCallback(
    async (projectId: string): Promise<void> => {
      await removeProjectFromRail(projectId, extractProjectId(location.pathname), {
        remove: skill.removeProject,
        showRemoved: onProjectRemoved,
        invalidateProjects: () => {
          invalidate(K.projects);
        },
        navigateToOverview: () => {
          navigate('/console');
        },
      });
    },
    [location.pathname, navigate, onProjectRemoved]
  );

  const renameProject = useCallback(async (projectId: string, name: string): Promise<void> => {
    await renameProjectInRail(projectId, name, {
      rename: skill.renameProject,
      invalidateProject: id => {
        invalidate(K.projects);
        invalidate(K.project(id));
      },
    });
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = projects ?? [];
    if (q.length === 0) return list;
    return list.filter(p => `${p.name} ${p.path}`.toLowerCase().includes(q));
  }, [projects, query]);

  const groups = useMemo(() => {
    const out: { owner: string; items: Project[] }[] = [];
    const seen = new Map<string, { owner: string; items: Project[] }>();
    for (const p of filtered) {
      const owner = ownerOf(p.name);
      let g = seen.get(owner);
      if (g === undefined) {
        g = { owner, items: [] };
        seen.set(owner, g);
        out.push(g);
      }
      g.items.push(p);
    }
    return out;
  }, [filtered]);

  // Pointer-driven resize; width clamps to [RAIL_MIN, RAIL_MAX] and persists
  // on release. Pointer capture keeps the drag alive outside the handle.
  const startResize = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthRef.current;
    let latest = startW;
    setResizing(true);
    const move = (ev: PointerEvent): void => {
      latest = Math.max(RAIL_MIN, Math.min(RAIL_MAX, startW + (ev.clientX - startX)));
      setWidth(latest);
    };
    const up = (): void => {
      setResizing(false);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      writePreference(RAIL_WIDTH_KEY, String(latest));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }, []);

  return (
    <nav
      aria-label="Projects"
      style={{ width, flexBasis: width }}
      className="relative flex h-full max-w-full shrink-0 flex-col border-r border-border bg-surface-inset"
    >
      {/* Header: brand + label + count + filter */}
      <div className="px-3.5 pb-2.5 pt-4">
        <div className="flex items-center gap-2.5 px-1 pb-4">
          <img
            src={withBasePath('/favicon.png')}
            alt=""
            aria-hidden="true"
            width={22}
            height={22}
            className="shrink-0 select-none"
            draggable={false}
          />
          <span className="brand-text text-base font-semibold tracking-tight">Archon</span>
          <span className="rounded-full border border-border px-2 py-0.5 font-mono text-console-10 uppercase tracking-widest text-text-tertiary">
            console
          </span>
        </div>
        <div className="flex items-center gap-2 px-1 pb-3">
          <span className="font-mono text-console-11 font-bold uppercase tracking-console-label text-text-tertiary">
            Projects
          </span>
          <span className="rounded-full border border-border bg-surface-elevated px-2 py-px font-mono text-console-11 font-bold text-text-secondary">
            {(projects ?? []).length}
          </span>
        </div>
        <div
          className="flex h-8.5 items-center gap-2 rounded-lg border bg-surface px-2.5 text-text-tertiary transition-colors focus-within:text-text-secondary"
          style={{ borderColor: 'var(--border)' }}
        >
          <span aria-hidden className="font-mono text-console-12 leading-none">
            ⌕
          </span>
          <input
            value={query}
            onChange={e => {
              setQuery(e.target.value);
            }}
            aria-label="Filter projects"
            placeholder="Filter projects…"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-console-13 text-text-primary outline-none placeholder:text-text-tertiary"
          />
          {query.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
              }}
              title="Clear"
              aria-label="Clear filter"
              className="rounded p-0.5 text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary"
            >
              <span aria-hidden className="text-console-11 leading-none">
                ✕
              </span>
            </button>
          ) : null}
        </div>
      </div>

      {/* ALL scope */}
      <div className="px-2.5">
        <button
          type="button"
          onClick={() => {
            navigate('/console');
          }}
          title="All projects"
          aria-label="All projects"
          aria-pressed={allSelected}
          className={`relative flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-console-13 font-medium transition-colors ${
            allSelected
              ? 'bg-surface-elevated text-text-primary'
              : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
          }`}
        >
          {allSelected ? (
            <span
              aria-hidden
              className="brand-bar pointer-events-none absolute -left-px bottom-2.25 top-2.25 w-0.75 rounded-r"
            />
          ) : null}
          <span>All projects</span>
        </button>
      </div>

      {/* Grouped project list */}
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2.5 pb-3 pt-1">
        {error !== undefined ? (
          <span
            title={error.message}
            className="mx-2 rounded border border-error/40 bg-error/10 px-2 py-1 font-mono text-console-10 text-error"
          >
            {error.message}
          </span>
        ) : null}
        {groups.map(g => (
          <div key={g.owner} className="mb-2">
            <div className="flex items-center gap-2 px-2 pb-1 pt-2">
              <span className="max-w-[70%] truncate font-mono text-console-11 font-semibold tracking-wider text-text-tertiary">
                {g.owner}
              </span>
              <span aria-hidden className="h-px flex-1 bg-border/60" />
            </div>
            {g.items.map(p => (
              <Fragment key={p.id}>
                <ProjectRow
                  project={p}
                  selected={scope === p.id}
                  onClick={() => {
                    navigate(projectPath(p.id));
                  }}
                  onRemove={() => removeProject(p.id)}
                  onRename={name => renameProject(p.id, name)}
                  onEditBaseBranch={() => {
                    setBranchProjectId(p.id);
                  }}
                  onEditEnv={() => {
                    setEnvProject(p);
                  }}
                />
                {scope === p.id ? <RailForgeCounts projectId={p.id} /> : null}
              </Fragment>
            ))}
          </div>
        ))}
        {groups.length === 0 && error === undefined ? (
          <div className="px-3 py-6 text-center text-console-13 text-text-tertiary">
            {query.trim() === ''
              ? 'No projects yet. Add one to get started.'
              : `No projects match “${query}”.`}
          </div>
        ) : null}
      </div>

      {/* Add project */}
      <div className="border-t border-border p-3">
        <button
          type="button"
          onClick={onAddProject}
          title="Add project"
          aria-label="Add project"
          className="flex w-full items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-left text-console-13 font-semibold text-text-secondary transition-colors hover:border-accent-bright/50 hover:bg-surface-hover hover:text-text-primary"
        >
          <span aria-hidden="true" className="text-base leading-none text-accent-bright">
            +
          </span>
          <span>Add project</span>
        </button>
      </div>

      {/* Console navigation */}
      <div className="flex flex-col gap-0.5 border-t border-border px-2.5 py-2">
        <NeedsYouLink />
        <RailNavLink to="/console/chat" icon={MessageSquare} label="Chat" />
        <RailNavLink to="/console/metrics" icon={ChartLine} label="Metrics" />
        {/* How it works of the packs projects stage: shown once a project stages one. */}
        {(projects ?? []).some(project => project.itemPacks.length > 0) ? (
          <RailNavLink to="/console/factory" icon={Factory} label="Factory" />
        ) : null}
        <RailNavLink to="/console/plugins" icon={Puzzle} label="Plugins" />
        <RailNavLink
          to="/console/settings"
          icon={Settings}
          label="Settings"
          title="Settings ( , )"
        />
      </div>

      <SessionMenu />

      {/* Resize handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        title="Drag to resize"
        onPointerDown={startResize}
        className="group absolute -right-1 top-0 z-10 flex h-full w-2.25 cursor-col-resize items-center justify-center"
      >
        <span
          aria-hidden
          className={`w-0.5 rounded-sm transition-all ${
            resizing
              ? 'h-full bg-accent-bright'
              : 'h-9 bg-transparent group-hover:h-14 group-hover:bg-accent-bright/60'
          }`}
        />
      </div>

      <EnvVarsDialog
        projectId={envProject?.id ?? ''}
        projectName={envProject?.name ?? ''}
        open={envProject !== null}
        onClose={() => {
          setEnvProject(null);
        }}
      />
      <BaseBranchDialog project={branchProject} onClose={closeBaseBranch} />
    </nav>
  );
}
