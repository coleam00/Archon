import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { act } from 'react';
import { installDom } from '../factory/test-dom.test-helpers';

const { dom, mount } = await installDom();
const originalResizeObserver = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
Object.defineProperty(globalThis, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: dom.ResizeObserver,
});
afterAll(() => {
  if (originalResizeObserver) {
    Object.defineProperty(globalThis, 'ResizeObserver', originalResizeObserver);
  } else Reflect.deleteProperty(globalThis, 'ResizeObserver');
});
const { ChatComposer } = await import('./ChatComposer');

const png = new File(['png'], 'shot.png', { type: 'image/png' });
const zip = new File(['zip'], 'bundle.zip', { type: 'application/zip' });

let container: HTMLElement;
let unmount: () => Promise<void>;

async function open(disabled: boolean): Promise<void> {
  ({ container, unmount } = await mount(<ChatComposer onSend={() => {}} disabled={disabled} />));
}
beforeEach(() => open(false));
afterEach(() => unmount());

/** Fires a drop or paste at the textarea, where both land, and says whether it was cancelled. */
async function fire(type: 'drop' | 'paste', files: File[], types = ['Files']): Promise<boolean> {
  const event = new dom.Event(type, { bubbles: true, cancelable: true });
  const key = type === 'drop' ? 'dataTransfer' : 'clipboardData';
  Object.defineProperty(event, key, { value: { types, files } });
  await act(async () => {
    container.querySelector('textarea')?.dispatchEvent(event as unknown as Event);
  });
  return event.defaultPrevented;
}

const pending = (): (string | null)[] =>
  [...container.querySelectorAll('[aria-label^="Remove "]')].map(b => b.getAttribute('aria-label'));

test('dropped files attach, and one the paperclip would skip is named as skipped', async () => {
  expect(await fire('drop', [png, zip])).toBe(true);
  expect(pending()).toEqual(['Remove shot.png']);
  expect(container.textContent).toContain('bundle.zip');
});

test('a pasted image attaches', async () => {
  await fire('paste', [png]);
  expect(pending()).toEqual(['Remove shot.png']);
});

test('a text paste is left to the textarea', async () => {
  expect(await fire('paste', [], ['text/plain'])).toBe(false);
  expect(pending()).toEqual([]);
});

test('a disabled composer attaches nothing, and keeps the browser from opening a dropped file', async () => {
  await unmount();
  await open(true);
  expect(await fire('drop', [png])).toBe(true);
  await fire('paste', [png]);
  expect(pending()).toEqual([]);
});
