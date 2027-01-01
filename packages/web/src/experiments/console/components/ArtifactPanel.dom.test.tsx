import { afterEach, expect, test } from 'bun:test';
import { installDom } from '../factory/test-dom.test-helpers';
import { invalidate, set } from '../store/cache';
import { K } from '../store/keys';
import type { RunArtifacts } from '../skills/runs';

const { mount, settle } = await installDom();
// Loaded after the window exists: react-dom reads it when it loads.
const { ArtifactPanel } = await import('./ArtifactPanel');

const file = (path: string): RunArtifacts['files'][number] => ({
  path,
  size: 7,
  modifiedAt: '2026-12-31T00:00:00.000Z',
});

let unmount = async (): Promise<void> => undefined;

afterEach(async () => {
  await unmount();
  invalidate(K.artifacts('run-1'));
});

/** The panel over the files `listed`, with `served` answering the read of the file it opens. */
async function panel(
  listed: Pick<RunArtifacts, 'files' | 'unreadable'>,
  served?: Response
): Promise<HTMLElement> {
  const artifacts: RunArtifacts = {
    kind: 'listing',
    runId: 'run-1',
    artifactsDir: '/artifacts/run-1',
    omitted: 0,
    ...listed,
  };
  set(K.artifacts('run-1'), artifacts);
  if (served) {
    globalThis.fetch = Object.assign(async () => served, {
      preconnect: globalThis.fetch.preconnect,
    });
  }
  const mounted = await mount(<ArtifactPanel runId="run-1" />);
  unmount = mounted.unmount;
  await settle();
  return mounted.container;
}

const notice = (container: HTMLElement): (string | null)[] =>
  [...container.querySelectorAll('[role="status"] li')].map(item => item.textContent);

test('names what could not be read above the files that could', async () => {
  const container = await panel(
    { files: [file('notes.txt')], unreadable: ['locked'] },
    new Response('the notes', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  );
  expect(notice(container)).toEqual(['locked']);
  expect(container.querySelector('nav')?.textContent).toContain('notes.txt');
  expect(container.querySelector('pre')?.textContent).toBe('the notes');
});

test('an unreadable artifacts directory is not shown as a run that wrote nothing', async () => {
  const container = await panel({ files: [], unreadable: [''] });
  expect(notice(container)).toEqual(['$ARTIFACTS_DIR']);
  expect(container.textContent).not.toContain('No artifacts written to disk');
});

test('a refused list says why, and not that the run wrote nothing', async () => {
  const message = 'The files of run run-1 are not on disk.';
  globalThis.fetch = Object.assign(
    async () =>
      Response.json(
        { error: message, refusal: { code: 'files_absent', message } },
        { status: 409 }
      ),
    { preconnect: globalThis.fetch.preconnect }
  );
  const mounted = await mount(<ArtifactPanel runId="run-1" />);
  unmount = mounted.unmount;
  await settle();
  expect(mounted.container.textContent).toContain(message);
  expect(mounted.container.textContent).not.toContain('No artifacts written to disk');
});

test('says a run wrote nothing when there is nothing listed or unreadable', async () => {
  const container = await panel({ files: [], unreadable: [] });
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).toContain('No artifacts written to disk');
});

test('shows a text file that ends in half a character', async () => {
  const container = await panel(
    { files: [file('build.log')], unreadable: [] },
    new Response(new TextEncoder().encode('step 1 ok\ncaf\u00e9').slice(0, -1), {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    })
  );
  expect(container.querySelector('pre')?.textContent).toStartWith('step 1 ok\ncaf');
});

test('a file that is not text is offered raw instead of decoded', async () => {
  const container = await panel(
    { files: [file('report.png')], unreadable: [] },
    new Response(new Uint8Array([0x89, 0x50, 0xff]), {
      headers: { 'Content-Type': 'application/octet-stream' },
    })
  );
  expect(container.textContent).toContain('This file is not text. Open raw to download it.');
  expect(container.querySelector('pre')).toBeNull();
});
