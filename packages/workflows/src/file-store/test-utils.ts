import { afterAll, beforeAll, spyOn } from 'bun:test';
import { open } from 'node:fs/promises';

/**
 * Makes `FileHandle.sync()` a no-op for the calling test file. The store fsyncs every
 * write and directory rename so a commit survives power loss; no test simulates power
 * loss, so the flush changes no result a test can observe, and it was most of the
 * file-store suites' time. Call at the top level of a test file.
 */
export function skipFsyncInThisFile(): void {
  let restore: (() => void) | undefined;
  beforeAll(async () => {
    const handle = await open(import.meta.path, 'r');
    const prototype: { sync: () => Promise<void> } = Object.getPrototypeOf(handle);
    await handle.close();
    const sync = spyOn(prototype, 'sync').mockResolvedValue(undefined);
    restore = () => sync.mockRestore();
  });
  afterAll(() => {
    restore?.();
  });
}
