import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { providerManifestSchema } from '../packages/plugin-manifest/src/index';
import { MAINTAINED_PROVIDER_IDS } from '../packages/provider-contract/src/registration';
import { COMPANION_SOURCE_FILES, companionSource } from './plugin-companion-sources';

const declared = MAINTAINED_PROVIDER_IDS.flatMap(
  id =>
    providerManifestSchema.parse(
      JSON.parse(
        readFileSync(
          resolve(import.meta.dir, `../plugins/provider-${id}/archon-plugin.json`),
          'utf8'
        )
      )
    ).companions ?? []
);

test('every companion a maintained provider declares has a build source on disk, and no other has one', () => {
  for (const file of declared) expect(existsSync(companionSource(file))).toBe(true);
  expect([...COMPANION_SOURCE_FILES].sort()).toEqual([...new Set(declared)].sort());
});
