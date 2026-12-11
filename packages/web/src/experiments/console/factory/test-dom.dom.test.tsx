import { describe, test } from 'bun:test';
import { installDom } from './test-dom.test-helpers';

function SessionReader({ useSession }: { useSession: () => unknown }): null {
  useSession();
  return null;
}

// installDom inside a describe scopes its teardown to that block, so the next test runs after
// the real afterAll has closed the window and removed `globalThis.window`.
describe('a fixture that mounted the real useSession', async () => {
  const { mount } = await installDom();
  // auth-client reads `document` when it loads, so it loads after the window exists.
  const { useSession } = await import('@/lib/auth-client');

  test('mounts and unmounts the session store', async () => {
    const mounted = await mount(<SessionReader useSession={useSession} />);
    await mounted.unmount();
  });
});

test('installDom teardown leaves nothing that touches window after it is gone', async () => {
  // Another file in this process may have left its own `window` global behind, which would hide
  // a pending cleanup. Remove it for longer than Nano Stores' 1 s unmount delay: a cleanup still
  // pending from the block above would call window.removeEventListener now and fail this test
  // with "window is not defined".
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'window');
  try {
    await new Promise(resolve => setTimeout(resolve, 1100));
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
  }
});
