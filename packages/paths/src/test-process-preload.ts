/**
 * What every process of a test run starts with. The test process loads it through
 * `scripts/test-preload.ts`, and every Bun child through `BUN_OPTIONS`; a child whose
 * environment drops or replaces `BUN_OPTIONS` gets none of it. It imports nothing from
 * `bun:test`: a child is not a test runner.
 */
import { open } from 'node:fs/promises';
import { installNetworkGuard } from './network-guard';

installNetworkGuard();

// `FileHandle.sync()` does nothing in a test run. The file store flushes every write and
// directory rename so a commit survives power loss; no test simulates power loss, and on CI's
// Linux runners the flush was most of a store test's wall time. A plain assignment, not
// `spyOn`: `mock.restore()` in a test file would bring the flush back.
// Bun exposes the FileHandle class only through an open handle.
const handle = await open(import.meta.path, 'r');
const fileHandlePrototype: { sync: () => Promise<void> } = Object.getPrototypeOf(handle);
await handle.close();
fileHandlePrototype.sync = () => Promise.resolve();
