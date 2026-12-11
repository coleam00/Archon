import { expect, test } from 'bun:test';
import { installDom, releaseAuthSession } from './test-dom.test-helpers';

const { mount } = await installDom();
// auth-client reads `document` when it loads, so it loads after the window exists.
const { useSession } = await import('@/lib/auth-client');

function SessionReader(): null {
  useSession();
  return null;
}

test('a released session store leaves nothing that touches window after it is gone', async () => {
  const mounted = await mount(<SessionReader />);
  await mounted.unmount();
  await releaseAuthSession();

  // Remove the window for longer than Nano Stores' 1 s unmount delay. A pending cleanup would
  // call window.removeEventListener now and fail this test with "window is not defined".
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  expect(windowDescriptor).toBeDefined();
  Reflect.deleteProperty(globalThis, 'window');
  try {
    await new Promise(resolve => setTimeout(resolve, 1100));
  } finally {
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
  }
});
