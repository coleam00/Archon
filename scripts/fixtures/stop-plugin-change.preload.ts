/**
 * Preload that ends the process with SIGKILL before it renames a file to the name in
 * `STOP_BEFORE_RENAME_TO`. For a plugin's executable that is after its receipt was placed.
 */
import { mock } from 'bun:test';
import * as fs from 'node:fs/promises';
import { basename } from 'node:path';

const real = { ...fs };
mock.module('node:fs/promises', () => ({
  ...real,
  async rename(source: string, target: string) {
    if (basename(target) === process.env.STOP_BEFORE_RENAME_TO) {
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => undefined);
    }
    await real.rename(source, target);
  },
}));
