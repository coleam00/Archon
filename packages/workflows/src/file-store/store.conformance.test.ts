import { afterEach, spyOn } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { trackTempRoots } from '@archon/paths/test-utils';
import { CONFORMANCE_CODEBASE_ID, describeWorkflowStoreConformance } from '../store-conformance';
import * as telemetry from '../run-terminal-telemetry';
import { createFileWorkflowStore } from './store';
import { commit, readJson } from './commit';
import { pathFor } from './admission-documents';

const roots = trackTempRoots();
let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
});
describeWorkflowStoreConformance('files', async () => {
  const root = roots(await mkdtemp(join(tmpdir(), 'workflow-files-')));
  const reports: string[] = [];
  const spy = spyOn(telemetry, 'reportRunTerminalTelemetry').mockImplementation(run => {
    reports.push(run.id);
  });
  restore = () => spy.mockRestore();
  const capacities = new Map<string, number>();
  const store = await createFileWorkflowStore({
    root,
    resourceCapacity: async resource => capacities.get(resource),
    // The host's codebase records, as every conformance target registers them.
    getCodebase: async id =>
      id === CONFORMANCE_CODEBASE_ID
        ? {
            id,
            name: 'conformance',
            repository_url: null,
            default_cwd: '/conformance',
            storage_key: null,
            kind: 'repo',
          }
        : null,
  });
  return {
    store,
    setResourceCapacity: async (resource, capacity) => {
      capacities.set(resource, capacity);
    },
    backdate: (id, dates) =>
      commit(root, [id], async runs => {
        const run = runs.get(id);
        if (!run) throw new Error('Missing run');
        Object.assign(run, dates);
        return { result: undefined, changes: { runs: [{ run }] } };
      }),
    seedPersistedWait: (id, wait) =>
      commit(root, [id], async runs => {
        const run = runs.get(id);
        if (!run) throw new Error('Missing run');
        run.metadata.wait = structuredClone(wait);
        return { result: undefined, changes: { runs: [{ run }] } };
      }),
    damageStartBinding: async (receiptId, bindingId) => {
      // The same field the SQL harness damages: the binding's intent, as text that is no intent.
      const path = join(root, pathFor('receipts', receiptId));
      const document = z
        .looseObject({ bindings: z.array(z.looseObject({ bindingId: z.string() })) })
        .parse(await readJson(path));
      const stored = document.bindings.find(item => item.bindingId === bindingId);
      if (!stored) throw new Error(`Missing binding '${bindingId}' of receipt '${receiptId}'`);
      stored.intent = '{';
      await writeFile(path, JSON.stringify(document));
    },
    forgetStartId: async receiptId => {
      const path = join(root, pathFor('receipts', receiptId));
      const { startIds: _startIds, ...older } = z.looseObject({}).parse(await readJson(path));
      await writeFile(path, JSON.stringify(older));
    },
    terminalReports: () => [...reports],
    close: async () => {},
  };
});
