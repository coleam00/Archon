/**
 * The tracker operation's conformance fixtures: every surface (core called directly, the CLI,
 * HTTP) runs them through its own transport, from `runOperatorConformance`, and must return
 * the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { currentProcessOwner } from '@archon/paths/process-owner';
import { clearConfigCache } from '../config/config-loader';
import {
  activateTrackerDestination,
  claimTrackerPass,
  itemTrackerDestinationId,
} from '../db/item-tracker';
import type { ConformanceHost } from './operation.conformance';

const PROJECT = 'conformance/tracked';

/** The tracker operation's fixtures, over the install `host` opens. */
export function trackerConformance(host: ConformanceHost): void {
  describe('tracker operations', () => {
    const { call } = host;
    const configPath = () => join(host.home, 'config.yaml');
    const config = async (): Promise<string | null> =>
      readFile(configPath(), 'utf8').catch(() => null);

    test('a project the itemTracker config does not list is refused, and the config is not written', async () => {
      const before = await config();
      expect(await call('trackerRelease', { project: PROJECT })).toMatchObject({
        ok: false,
        refusal: { code: 'untracked_project', message: expect.stringContaining(PROJECT) },
      });
      expect(await config()).toBe(before);
    });

    test('a release lets go of a pass this host cannot prove gone, and refuses one still running here', async () => {
      const before = await config();
      await writeFile(
        configPath(),
        `${before ?? ''}\nitemTracker:\n  projects:\n    - project: ${PROJECT}\n      repo: { host: github.com, path: conformance/tracked }\n      keys: [{ prefix: '#', kind: issue }]\n`
      );
      // The core surface reads the config in this process, where a load may have cached it.
      clearConfigCache();
      const destination = itemTrackerDestinationId(PROJECT);
      try {
        await activateTrackerDestination(PROJECT, destination, async () => []);
        const release = () => call('trackerRelease', { project: PROJECT });
        expect(await release()).toEqual({
          ok: true,
          result: { project: PROJECT, outcome: 'not_held' },
        });

        const elsewhere = { ...currentProcessOwner, host: 'elsewhere' };
        expect(await claimTrackerPass(destination, elsewhere, false)).toEqual({ claimed: true });
        expect(await release()).toEqual({
          ok: true,
          result: { project: PROJECT, outcome: 'released' },
        });

        expect(await claimTrackerPass(destination, currentProcessOwner, false)).toEqual({
          claimed: true,
        });
        expect(await release()).toMatchObject({
          ok: false,
          refusal: { code: 'owner_running', message: expect.stringContaining(PROJECT) },
        });
      } finally {
        await writeFile(configPath(), before ?? '');
        clearConfigCache();
      }
    });
  });
}
