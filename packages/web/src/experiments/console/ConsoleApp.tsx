import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { Navigate, Routes, Route, useLocation, useNavigate } from 'react-router';
import { ProjectRail } from './components/ProjectRail';
import { RemovedProjects } from './components/RemovedProjects';
import { UpdateBanner } from './components/UpdateBanner';
import { AddProjectDialog } from './components/AddProjectDialog';
import { ProjectPalette } from './components/ProjectPalette';
import { KeymapHelp } from './components/KeymapHelp';
import { RunsPage } from './routes/RunsPage';
import { RunDetailPage } from './routes/RunDetailPage';
import { BoardPage } from './routes/BoardPage';
import { OverviewPage } from './routes/OverviewPage';
import { NeedsYouPage } from './routes/NeedsYouPage';
import { ProjectNeedsYouPage } from './routes/ProjectNeedsYouPage';
import { PackSettingsPage } from './routes/PackSettingsPage';
import { PackSetupPage } from './routes/PackSetupPage';
import { MetricsPage } from './routes/metrics/MetricsPage';
import { ForgePage } from './routes/ForgePage';
import { PluginsPage } from './routes/PluginsPage';
import { ChatPage } from './routes/ChatPage';
import { SettingsPage } from './routes/SettingsPage';
import { FactoryHome, HowItWorksPage } from './factory/how-it-works/HowItWorksPage';
import { projectPath } from './primitives/run';
import type { RemovedProject } from './skills/projects';
import { invalidate } from './store/cache';
import { K } from './store/keys';
import { useKeymap, type Binding } from './lib/keymap';
import { useAttentionStreamSSE, useDashboardSSE } from './lib/sse';
import { useRunAttentionAlerts } from './lib/attention-alerts';
import { SHORTCUTS } from './lib/shortcuts';
import './theme.css';
import './factory/factory.css';

// console-token-exception max-w-[calc(100vw-3rem)] -- Leave a dismissible strip beside the mobile navigation rail.
const MOBILE_RAIL = 'fixed inset-y-0 left-0 z-30 flex max-w-[calc(100vw-3rem)] shadow-xl';

export function ConsoleApp(): ReactElement {
  const [addOpen, setAddOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [railOpen, setRailOpen] = useState(false);
  const [removals, setRemovals] = useState<readonly RemovedProject[]>([]);
  const showRemoved = useCallback((removed: RemovedProject): void => {
    setRemovals(shown => [removed, ...shown]);
  }, []);
  useDashboardSSE(useRunAttentionAlerts());
  useAttentionStreamSSE();
  useEffect(() => {
    setRailOpen(false);
  }, [pathname]);

  // `n` (new run) is owned by DraftRunCard's own window listener — only
  // mounted when a project is scoped — and stays there.
  const globalBindings = useMemo<readonly Binding[]>(
    () => [
      {
        keys: ['p'],
        label: 'Pick a project',
        run: (): void => {
          setPaletteOpen(true);
        },
      },
      {
        keys: ['?'],
        label: 'Show help',
        run: (): void => {
          setHelpOpen(v => !v);
        },
      },
      {
        keys: [','],
        label: 'Open settings',
        run: (): void => {
          navigate('/console/settings');
        },
      },
    ],
    [navigate]
  );
  useKeymap({
    bindings: globalBindings,
    enabled: !addOpen && !paletteOpen && !helpOpen,
  });

  return (
    <div className="console-root flex h-screen w-screen flex-col bg-surface text-text-primary">
      <UpdateBanner />
      <header className="flex items-center gap-3 border-b border-border px-3 py-2 md:hidden">
        <button
          type="button"
          aria-controls="project-navigation"
          aria-expanded={railOpen}
          onClick={() => {
            setRailOpen(open => !open);
          }}
          className="rounded border border-border px-3 py-2"
        >
          {railOpen ? 'Close navigation' : 'Projects and settings'}
        </button>
        <span className="font-semibold">Archon</span>
      </header>
      <div className="flex min-h-0 flex-1">
        {railOpen ? (
          <button
            type="button"
            aria-label="Close navigation"
            onClick={() => {
              setRailOpen(false);
            }}
            className="fixed inset-0 z-20 bg-black/60 md:hidden"
          />
        ) : null}
        <div
          id="project-navigation"
          className={`${railOpen ? MOBILE_RAIL : 'hidden'} md:static md:z-auto md:flex md:max-w-none md:shadow-none`}
        >
          <ProjectRail
            onAddProject={() => {
              setAddOpen(true);
              setRailOpen(false);
            }}
            onProjectRemoved={showRemoved}
          />
        </div>
        <main className="flex min-w-0 flex-1 flex-col">
          <RemovedProjects
            removals={removals}
            onDismiss={projectId => {
              setRemovals(shown => shown.filter(({ removed }) => removed.id !== projectId));
            }}
          />
          <Routes>
            <Route index element={<RunsPage />} />
            <Route path="needs-you" element={<NeedsYouPage />} />
            <Route path="chat" element={<ChatPage />} />
            <Route path="metrics" element={<MetricsPage />} />
            <Route path="metrics/details" element={<MetricsPage view="details" />} />
            <Route path="plugins" element={<PluginsPage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="r/:runId" element={<RunDetailPage />} />
            <Route path="factory" element={<FactoryHome />} />
            <Route path="factory/:pack" element={<Navigate to="how-it-works" replace />} />
            <Route path="factory/:pack/how-it-works" element={<HowItWorksPage />} />
            <Route path="*" element={<Navigate to="/console" replace />} />
            <Route path="p/:projectId" element={<RunsPage />} />
            <Route path="p/:projectId/overview" element={<OverviewPage />} />
            <Route path="p/:projectId/board" element={<BoardPage />} />
            <Route path="p/:projectId/needs-you" element={<ProjectNeedsYouPage />} />
            <Route path="p/:projectId/packs/:pack/setup" element={<PackSetupPage />} />
            <Route path="p/:projectId/packs/:pack/settings" element={<PackSettingsPage />} />
            <Route path="p/:projectId/chat" element={<ChatPage />} />
            <Route path="p/:projectId/metrics" element={<MetricsPage />} />
            <Route path="p/:projectId/metrics/details" element={<MetricsPage view="details" />} />
            <Route path="p/:projectId/forge" element={<ForgePage />} />
            <Route path="p/:projectId/r/:runId" element={<RunDetailPage />} />
          </Routes>
        </main>
      </div>

      <AddProjectDialog
        open={addOpen}
        onClose={() => {
          setAddOpen(false);
        }}
        onAdded={project => {
          invalidate(K.projects);
          navigate(projectPath(project.id));
        }}
      />

      <ProjectPalette
        open={paletteOpen}
        onClose={() => {
          setPaletteOpen(false);
        }}
      />

      <KeymapHelp
        open={helpOpen}
        onClose={() => {
          setHelpOpen(false);
        }}
        groups={SHORTCUTS}
      />
    </div>
  );
}
