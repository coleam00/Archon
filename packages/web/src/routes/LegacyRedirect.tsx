import { Navigate, matchPath, useLocation } from 'react-router';
import { runDetailPath } from '../experiments/console/primitives/run';

export const PUSH_RUN_PATH = '/runs/:runId';

export function legacyDestination(pathname: string): string {
  const path = pathname === '/legacy' ? '/' : pathname.replace(/^\/legacy\//, '/');
  if (path === '/settings') return '/console/settings';

  const run = matchPath(PUSH_RUN_PATH, path) ?? matchPath('/workflows/runs/:runId', path);
  if (run?.params.runId) return runDetailPath({ id: run.params.runId, projectId: null });

  return '/console';
}

export function LegacyRedirect(): React.ReactElement {
  const { pathname } = useLocation();
  return <Navigate to={legacyDestination(pathname)} replace />;
}
