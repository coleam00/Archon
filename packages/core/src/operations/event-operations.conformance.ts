/**
 * The event list's conformance fixtures: every surface (core called directly, the CLI, HTTP)
 * runs them from `runOperatorConformance` and must return the same list for the same files.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeEventFiles } from '../workflows/event-files.test-fixture';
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
        repo: { host: 'forge.test', path: 'acme/parcels' }, reads: [{ kind: 'wait' }],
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
      const unplaced = read.projects.find(({ project }) => project === null)?.events ?? [];
      const listed = new Map(unplaced.map(event => [event.bindingId, event]));
      expect(listed.get('quiet')).toMatchObject({
        described: false,
        workflow: null,
        reason: 'its plugin does not say what it is or how it is served',
      });
      expect(listed.get('broken')).toMatchObject({
        reason: 'it does not load, so nothing starts it',
        fault: { file: files.broken },
      });
      expect(read.faults.map(({ file }) => file)).toEqual([files.broken ?? '']);
      expect(read.faults[0]?.reason).toContain('binding.cwd: is missing');
    });

    test('lists one project, and refuses a project it does not know', async () => {
      const one = await host.call('eventList', { project: host.codebaseId });
      if (!one.ok) throw new Error(JSON.stringify(one.refusal));
      const { projects } = one.result as EventsRead;
      expect(projects.map(({ project }) => project?.id)).toEqual([host.codebaseId]);
      expect(await host.call('eventList', { project: 'no-such-project' })).toMatchObject({
        ok: false,
        refusal: { code: 'unknown_project' },
      });
    });
  });
}
