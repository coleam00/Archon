import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BaseBranchInspection } from './console/skills/projects';
import type { ProjectRegistration } from './console/skills/projects';

const states: unknown[] = [];
let cursor = 0;
const effects: React.EffectCallback[] = [];
const cleanups: (() => void)[] = [];
const react = { ...React };
mock.module('react', () => ({
  ...react,
  useState: <T,>(initial: T): [T, (value: T) => void] => {
    const index = cursor++;
    if (!(index in states)) states[index] = initial;
    return [
      states[index] as T,
      (value): void => {
        states[index] = value;
      },
    ];
  },
  useEffect: (effect: React.EffectCallback): void => {
    effects.push(effect);
  },
}));
const inspect = mock(
  async (): Promise<BaseBranchInspection> => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })
);
const addUrl = mock(async (): Promise<ProjectRegistration> => {
  throw new Error('stop after submission');
});
const addPath = mock(async (): Promise<ProjectRegistration> => {
  throw new Error('stop after submission');
});
mock.module('./console/skills', () => ({
  inspectProjectBaseBranch: inspect,
  addProjectByUrl: addUrl,
  addProjectByPath: addPath,
  getProjectConfig: mock(),
  setProjectBaseBranch: mock(),
  getMetrics: mock(),
  getMetricViews: mock(),
  getProjectForge: mock(),
  getRunGraph: mock(),
  changePlugin: mock(),
  listPlugins: mock(),
  listMarketplace: mock(),
  answerAttentionItem: mock(),
  endTurnRequest: mock(),
  pauseRun: mock(),
  restartRun: mock(),
  readStart: mock(),
  getConversation: mock(),
  cancelConversation: mock(),
  checkAgentCredential: mock(),
  listProviderModels: mock(),
  getWhoami: mock(),
  listRunsTab: mock(),
  listActiveRuns: mock(),
  RUNS_PAGE: 50,
}));
const addProjectDialogComponent = (await import('./console/components/AddProjectDialog'))
  .AddProjectDialog;
const noop = mock(() => undefined);
const onClose = mock(() => undefined);
const onAdded = mock(() => undefined);
const originalWindow = globalThis.window;
const timers: (() => void)[] = [];
globalThis.window = {
  setTimeout: (callback: () => void) => {
    timers.push(callback);
    return timers.length;
  },
  clearTimeout: noop,
  addEventListener: noop,
  removeEventListener: noop,
} as unknown as Window & typeof globalThis;

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  states.length = 0;
  effects.length = 0;
  timers.length = 0;
  addUrl.mockClear();
  addPath.mockClear();
  onClose.mockClear();
  onAdded.mockClear();
});

function render(): React.ReactElement | null {
  cursor = 0;
  return addProjectDialogComponent({ open: true, onClose, onAdded });
}
interface ControlProps {
  children?: React.ReactNode;
  placeholder?: string;
  'aria-label'?: string;
  disabled?: boolean;
  type?: string;
  onChange?: (event: { target: { value: string; checked?: boolean } }) => void;
  onClick?: () => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
}
function findControl(
  tree: React.ReactNode,
  match: (element: React.ReactElement<ControlProps>) => boolean
): ControlProps | undefined {
  if (React.isValidElement<ControlProps>(tree)) {
    if (match(tree)) return tree.props;
    for (const child of React.Children.toArray(tree.props.children)) {
      const found = findControl(child, match);
      if (found) return found;
    }
  }
  return undefined;
}
function control(
  tree: React.ReactNode,
  match: (element: React.ReactElement<ControlProps>) => boolean
): ControlProps {
  const found = findControl(tree, match);
  if (!found) throw new Error('Control not found');
  return found;
}

/** The dialog once it has inspected the repository `source` names, whose remote default is dev. */
async function inspected(mode: 'url' | 'path', source: string): Promise<React.ReactElement | null> {
  let tree = render();
  if (mode === 'path') {
    control(
      tree,
      el => el.type === 'button' && React.Children.toArray(el.props.children).includes('Local path')
    ).onClick?.();
    tree = render();
  }
  control(tree, el => el.type === 'input' && el.props.placeholder !== undefined).onChange?.({
    target: { value: source },
  });
  render();
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  for (const timer of timers.splice(0)) timer();
  await Promise.resolve();
  return render();
}

for (const [mode, edited] of [
  ['url', null],
  ['url', 'release'],
  ['url', 'dev'],
  ['path', 'release'],
] as const) {
  test(`${mode}: displayed dev submits ${edited === 'release' ? 'an explicit choice' : 'null'} after editing ${String(edited)}`, async () => {
    const source = mode === 'url' ? 'https://example.com/repo' : '/repo';
    let tree = await inspected(mode, source);
    expect(renderToStaticMarkup(tree)).toContain('value="dev"');
    const branch = control(tree, el => el.props['aria-label'] === 'Base branch');
    if (edited !== null) {
      branch.onChange?.({ target: { value: 'release' } });
      branch.onChange?.({ target: { value: edited } });
      tree = render();
    }
    control(tree, el => el.type === 'form').onSubmit?.({ preventDefault: noop });
    await Promise.resolve();
    expect(mode === 'url' ? addUrl : addPath).toHaveBeenCalledWith(
      source,
      edited === 'release' ? 'release' : null,
      ...(mode === 'path' ? [false] : [])
    );
  });
}

test('a path in no git repository submits only once folder is chosen', async () => {
  inspect.mockResolvedValueOnce({ kind: 'folder' });
  let tree = render();
  control(
    tree,
    el => el.type === 'button' && React.Children.toArray(el.props.children).includes('Local path')
  ).onClick?.();
  tree = render();
  control(tree, el => el.type === 'input' && el.props.placeholder !== undefined).onChange?.({
    target: { value: '/tmp/notes' },
  });
  tree = render();
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  for (const timer of timers.splice(0)) timer();
  await Promise.resolve();
  tree = render();
  expect(renderToStaticMarkup(tree)).toContain('This path is not in a git repository');
  expect(control(tree, el => el.props.type === 'submit').disabled).toBe(true);
  control(tree, el => el.type === 'form').onSubmit?.({ preventDefault: noop });
  await Promise.resolve();
  expect(addPath).not.toHaveBeenCalled();

  control(tree, el => el.props.type === 'checkbox').onChange?.({
    target: { value: '', checked: true },
  });
  tree = render();
  expect(control(tree, el => el.props.type === 'submit').disabled).toBe(false);
  control(tree, el => el.type === 'form').onSubmit?.({ preventDefault: noop });
  await Promise.resolve();
  expect(addPath).toHaveBeenCalledWith('/tmp/notes', null, true);
});

test('an already registered path submits without the folder choice or a base branch', async () => {
  inspect.mockResolvedValueOnce({ kind: 'registered' });
  let tree = render();
  control(
    tree,
    el => el.type === 'button' && React.Children.toArray(el.props.children).includes('Local path')
  ).onClick?.();
  tree = render();
  control(tree, el => el.type === 'input' && el.props.placeholder !== undefined).onChange?.({
    target: { value: '/tmp/notes' },
  });
  tree = render();
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  for (const timer of timers.splice(0)) timer();
  await Promise.resolve();
  tree = render();
  expect(renderToStaticMarkup(tree)).toContain('This path is already registered');
  expect(renderToStaticMarkup(tree)).not.toContain('Base branch');
  expect(control(tree, el => el.props.type === 'submit').disabled).toBe(false);
  control(tree, el => el.type === 'form').onSubmit?.({ preventDefault: noop });
  await Promise.resolve();
  expect(addPath).toHaveBeenCalledWith('/tmp/notes', null, false);
});

test('explicit folder selection submits a git root without inspection and ignores a late result', async () => {
  let resolveInspection: ((value: BaseBranchInspection) => void) | undefined;
  inspect.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveInspection = resolve;
      })
  );
  let tree = render();
  control(
    tree,
    el => el.type === 'button' && React.Children.toArray(el.props.children).includes('Local path')
  ).onClick?.();
  tree = render();
  control(tree, el => el.type === 'input' && el.props.placeholder !== undefined).onChange?.({
    target: { value: '/git-root' },
  });
  tree = render();
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  for (const timer of timers.splice(0)) timer();
  control(tree, el => el.props.type === 'checkbox').onChange?.({
    target: { value: '', checked: true },
  });
  for (const cleanup of cleanups.splice(0)) cleanup();
  tree = render();
  for (const effect of effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  }
  resolveInspection?.({ kind: 'repo', defaultBranch: 'dev', reason: null });
  await Promise.resolve();
  tree = render();
  const markup = renderToStaticMarkup(tree);
  expect(markup).toContain('Register as a folder project');
  expect(markup).toContain('even if this is a git repository');
  expect(markup).not.toContain('Base branch');
  expect(markup).not.toContain('Checking remote default');
  expect(control(tree, el => el.props.type === 'submit').disabled).toBe(false);
  control(tree, el => el.type === 'form').onSubmit?.({ preventDefault: noop });
  await Promise.resolve();
  expect(addPath).toHaveBeenCalledWith('/git-root', null, true);
});

test.each([
  ['stays open with the message when the base branch was not checked', 'could not be read', 0],
  ['closes when it was checked', undefined, 1],
])('an added project %s', async (_, message, closes) => {
  const project = {
    id: 'p',
    name: 'acme/app',
    kind: 'repo' as const,
    key: 'acme/app',
    path: '/app',
    baseBranch: 'release',
  };
  addPath.mockResolvedValueOnce({
    project,
    registered: true,
    ...(message ? { baseBranchUnchecked: { kind: 'remote_unavailable', message } } : {}),
  });
  const tree = await inspected('path', '/app');
  control(tree, el => el.props['aria-label'] === 'Base branch').onChange?.({
    target: { value: 'release' },
  });
  control(render(), el => el.type === 'form').onSubmit?.({ preventDefault: noop });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(addPath).toHaveBeenCalledWith('/app', 'release', false);
  expect(onAdded).toHaveBeenCalledWith(project);
  expect(onClose).toHaveBeenCalledTimes(closes);
  const after = render();
  if (message) {
    expect(renderToStaticMarkup(after)).toContain(message);
    expect(findControl(after, el => el.type === 'form')).toBeUndefined();
  }
});

afterAll(() => {
  globalThis.window = originalWindow;
});
