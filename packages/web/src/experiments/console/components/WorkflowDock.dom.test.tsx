/** The run tray over a server that answers from its query, as the chat page mounts it. */
import { afterEach, expect, test } from 'bun:test';
import { MemoryRouter } from 'react-router';
import { installDom } from '../factory/test-dom.test-helpers';
import type { ListedRun } from '../primitives/run.test-fixtures';
import { endedRuns, olderRun, serveRuns } from '../routes/runs-api.test-helpers';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';

const { mount, settle } = await installDom();
const { WorkflowDock } = await import('./WorkflowDock');

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  for (const prefix of ['runs', 'attention']) invalidate(prefix);
});

async function trayOver(rows: readonly ListedRun[]): Promise<HTMLElement> {
  const served = serveRuns(() => rows);
  set(K.attention, { runs: [], stuck: [], entries: [], asks: [], degraded: [] });
  const mounted = await mount(
    <MemoryRouter>
      <WorkflowDock projectId="p1" />
    </MemoryRouter>
  );
  cleanup = async (): Promise<void> => {
    await mounted.unmount();
    served.restore();
  };
  await settle();
  return mounted.container;
}

test('the tray holds the active runs that are older than the newest 50', async () => {
  const tray = await trayOver([
    ...endedRuns(50),
    olderRun('old-running', 'running'),
    olderRun('old-paused', 'paused'),
  ]);
  expect(tray.querySelector('button')?.textContent).toContain('Active workflows2');
});

test('the tray counts every active run, however many pages they take', async () => {
  const tray = await trayOver(
    Array.from({ length: 230 }, (_, n) => olderRun(`run-${String(n)}`, 'running'))
  );
  expect(tray.querySelector('button')?.textContent).toContain('Active workflows230');
});
