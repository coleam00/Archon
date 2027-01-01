/**
 * The event list's conformance fixtures: every surface (core called directly, the CLI, HTTP)
 * runs them from `runOperatorConformance` and must return the same list for the same files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DAILY_AT_EIGHT, placeClockFile } from '../workflows/clock-rules.test-fixture';
import { writeEventFiles } from '../workflows/event-files.test-fixture';
import { readEventFiles } from '../workflows/event-files';
import { eventWatcherRecorder } from '../workflows/event-watchers';
import type { EventsRead } from '../workflows/events-read';
import type { ConformanceHost } from './operation.conformance';

/** A plugin that describes every binding but one named `quiet`, and refuses one named `broken`. */
const PLUGIN = `export default ({ bindings }) => ({
  receive: async () => ({ status: 'rejected', reason: 'unauthenticated' }),
  observe: async () => ({ acceptances: [], unserved: [], failed: [] }),
  bindings: bindings.flatMap(({ binding: { bindingId, cwd } }) =>
    bindingId === 'quiet' ? []
    : bindingId === 'broken' ? [{ bindingId, refused: [{ path: 'binding.cwd', message: 'is missing' }] }]
    : [{
        bindingId, event: 'parcel', workflow: 'unpack', cwd, delivered: false,
        repo: { host: 'forge.test', path: 'acme/parcels' }, reads: [
          { kind: 'label', repo: { host: 'forge.test', path: 'acme/parcels' }, label: 'open' },
          { kind: 'label', repo: { host: 'forge.test', path: 'acme/parcels' }, label: 'closed', labellers: [] },
        ],
      }]
  ),
});\n`;

/** The event list's fixtures, over the install `host` opens. */
export function eventConformance(host: ConformanceHost): void {
  describe('event list', () => {
    const events = () => join(host.home, 'events');
    const triggers = () => join(host.home, 'triggers');
    afterAll(async () => {
      await rm(events(), { recursive: true, force: true });
      await rm(join(triggers(), 'by-hand.json'), { force: true });
      await rm(join(triggers(), 'daily.json'), { force: true });
      await rm(join(triggers(), 'look.json'), { force: true });
    });

    test('lists each binding under its project with what starts it, and names what does not load', async () => {
      const module = join(host.home, 'parcel-source.ts');
      await writeFile(module, PLUGIN);
      const bindings = [
        { binding: { bindingId: 'parcels', cwd: host.home }, settings: { label: 'urgent' } },
        { binding: { bindingId: 'quiet' } },
        { binding: { bindingId: 'broken' } },
      ];
      const files = await writeEventFiles(
        [
          {
            sourceInstanceId: 'depot',
            module,
            config: {},
            observe: { everySeconds: 60 },
            bindings,
          },
        ],
        events()
      );
      await mkdir(triggers(), { recursive: true });
      const fire = join(triggers(), 'by-hand.json');
      await writeFile(
        fire,
        JSON.stringify({
          version: 1,
          sourceInstanceId: 'by-hand',
          binding: {
            bindingId: 'by-hand',
            bindingRevision: null,
            capacity: 1,
            hostId: host.hostId,
            runAsUserId: 'operator',
            resource: 'by-hand',
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'unpack',
              inputs: {},
              isolation: { kind: 'default' },
            },
          },
        })
      );

      const daily = await placeClockFile(host.home, {
        runAsUserId: 'operator',
        name: 'daily',
        cwd: host.home,
      });

      const look = await placeClockFile(host.home, {
        runAsUserId: 'operator',
        name: 'look',
        cwd: host.home,
        attention: { minIntervalSeconds: 3600 },
      });

      const outcome = await host.call('eventList', {});
      if (!outcome.ok) throw new Error(JSON.stringify(outcome.refusal));
      const read = outcome.result as EventsRead;
      expect(read.sources).toMatchObject([
        { sourceInstanceId: 'depot', everySeconds: 60, loaded: true },
      ]);
      const own = read.projects.find(({ project }) => project?.id === host.codebaseId);
      expect(own?.events).toMatchObject([
        {
          bindingId: 'parcels',
          file: files.parcels,
          event: 'parcel',
          workflow: 'unpack',
          labels: [
            { label: 'open', labellers: null },
            { label: 'closed', labellers: [] },
          ],
          settings: { label: 'urgent' },
          observed: true,
          everySeconds: 60,
          delivered: false,
          fault: null,
        },
      ]);
      expect(own?.fires.find(({ bindingId }) => bindingId === 'by-hand')).toMatchObject({
        workflow: 'unpack',
        command: `archon trigger fire --binding ${fire}`,
      });
      // A clock rule shows its times and is not among those fired by hand.
      const atEight = expect.stringMatching(/T08:00:00\+0[12]:00$/);
      expect(own?.clocks).toEqual([
        {
          bindingId: 'daily',
          file: daily,
          workflow: 'weekly',
          cwd: host.home,
          pack: null,
          timeZone: DAILY_AT_EIGHT.timeZone,
          next: atEight,
          last: {
            scheduledFor: atEight,
            standing: 'before_rule',
            recordedAt: null,
            startId: null,
            receiptId: null,
          },
        },
      ]);
      // So does an attention rule, with its gap, before any process has looked at it.
      expect(own?.attention).toEqual([
        {
          bindingId: 'look',
          file: look,
          workflow: 'weekly',
          cwd: host.home,
          pack: null,
          minIntervalSeconds: 3600,
          last: null,
          waiting: 0,
        },
      ]);
      const fired = own?.fires.map(({ bindingId }) => bindingId);
      expect(fired).not.toContain('daily');
      expect(fired).not.toContain('look');
      const unplaced = read.projects.find(({ project }) => project === null)?.events ?? [];
      const listed = new Map(unplaced.map(event => [event.bindingId, event]));
      expect(listed.get('quiet')).toMatchObject({
        described: false,
        workflow: null,
        reason: 'not described: its plugin does not say what it is or how it is served',
      });
      expect(listed.get('broken')).toMatchObject({
        reason: 'it does not load, so nothing starts it',
        observed: null,
        delivered: null,
        keptBy: [],
        fault: { file: files.broken },
      });
      expect(read.faults.map(({ file }) => file)).toEqual([files.broken ?? '']);
      expect(read.faults[0]?.reason).toContain('binding.cwd: is missing');
    });

    test('says which running watcher still runs a binding or source that no longer loads', async () => {
      const listedWhile = async (file: string) => {
        const owned = await readEventFiles(events());
        await eventWatcherRecorder('watch', [], join(host.home, 'event-watchers')).pass(
          {
            sources: [],
            faults: [],
            files: [...owned.sources, ...owned.bindings].map(entry => ({
              file: entry.file,
              seen: entry.digest,
              state: entry.file === file ? 'last_good' : 'loaded',
            })),
          },
          []
        );
        const listed = await host.call('eventList', {});
        if (!listed.ok) throw new Error(JSON.stringify(listed.refusal));
        return (listed.result as EventsRead).projects.flatMap(project => project.events);
      };
      const { sources, bindings } = await readEventFiles(events());
      const source = sources[0]?.file ?? '';
      const text = await readFile(source, 'utf8');
      const broken =
        bindings.find(({ entry }) => entry?.binding.bindingId === 'broken')?.file ?? '';
      try {
        const kept = expect.stringContaining('but the version loaded before still runs in a wake');
        const one = (await listedWhile(broken)).find(({ bindingId }) => bindingId === 'broken');
        expect(one).toMatchObject({ described: false, keptBy: [expect.any(String)], reason: kept });
        await writeFile(source, '{');
        const all = await listedWhile(source);
        expect(all.map(({ reason }) => reason)).toEqual([kept, kept, kept]);
      } finally {
        await writeFile(source, text);
        await rm(join(host.home, 'event-watchers'), { recursive: true, force: true });
      }
    });

    test('lists one project with what may be its, and refuses a project it does not know', async () => {
      const one = await host.call('eventList', { project: host.codebaseId });
      if (!one.ok) throw new Error(JSON.stringify(one.refusal));
      const { projects } = one.result as EventsRead;
      expect(projects.map(({ project }) => project?.id)).toEqual([host.codebaseId, undefined]);
      expect(projects[1]?.events.map(({ bindingId }) => bindingId).sort()).toEqual([
        'broken',
        'quiet',
      ]);
      expect(await host.call('eventList', { project: 'no-such-project' })).toMatchObject({
        ok: false,
        refusal: { code: 'unknown_project' },
      });
    });
  });
}
