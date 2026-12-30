import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { releaseAsset } from '../packages/paths/src/release-asset';
import { serverReleaseAsset } from '../packages/paths/src/server-launch';
import {
  chatManifestSchema,
  forgeManifestSchema,
  pluginCompanionAsset,
  pluginReleaseAsset,
  providerManifestSchema,
} from '../packages/plugin-manifest/src/index';
import { MAINTAINED_PROVIDER_IDS } from '../packages/provider-contract/src/registration';

// `* text=auto` checks this workflow out with CRLF on Windows CI. Normalizing here lets every
// pattern below anchor on LF, so a stray `\r` can never reach a capture.
const workflow = readFileSync(
  resolve(import.meta.dir, '../.github/workflows/release.yml'),
  'utf8'
).replace(/\r\n/g, '\n');

// build-binaries.sh names each maintained provider plugin and its companion files from its
// manifest.
const providerManifests = MAINTAINED_PROVIDER_IDS.map(id =>
  providerManifestSchema.parse(
    JSON.parse(
      readFileSync(resolve(import.meta.dir, `../plugins/provider-${id}/archon-plugin.json`), 'utf8')
    )
  )
);

function providerPluginAssets(target: string): string[] {
  return providerManifests.map(manifest => pluginReleaseAsset(manifest.executable, target));
}

// build-binaries.sh also builds the first-party forge and chat plugins.
const otherPluginExecutables = [
  forgeManifestSchema.parse(
    JSON.parse(
      readFileSync(resolve(import.meta.dir, '../plugins/forge-github/archon-plugin.json'), 'utf8')
    )
  ).executable,
  chatManifestSchema.parse(
    JSON.parse(
      readFileSync(resolve(import.meta.dir, '../plugins/chat-slack/archon-plugin.json'), 'utf8')
    )
  ).executable,
];

/** One asset per companion file, whatever the target. */
const providerCompanionAssets = providerManifests.flatMap(manifest =>
  (manifest.companions ?? []).map(file => pluginCompanionAsset(manifest.executable, file))
);

test('release checksums include each release artifact once', () => {
  const targets = [...workflow.matchAll(/^ +target: (\S+)$/gm)].map(match => match[1]);
  const binaries = [...workflow.matchAll(/^ +binary: (\S+)$/gm)].map(match => match[1]);
  const webDist = workflow.match(/^ *-czf dist\/(\S+) /m)?.[1];
  const checksumOperands = workflow.match(/^ *sha256sum (.+) > checksums\.txt$/m)?.[1];

  // A missed derivation would leave nothing to compare and pass vacuously.
  if (
    targets.length === 0 ||
    binaries.length !== targets.length ||
    webDist === undefined ||
    checksumOperands === undefined
  ) {
    throw new Error('release.yml no longer declares the artifacts or checksum command read here');
  }

  // `archon update` downloads the archon asset by the name `releaseAsset` gives it.
  expect(binaries).toEqual(targets.map(target => releaseAsset('archon', target)));

  const releaseArtifacts = [
    ...binaries,
    ...targets.map(serverReleaseAsset),
    ...targets.flatMap(providerPluginAssets),
    ...providerCompanionAssets,
    webDist,
  ];
  const operands = checksumOperands.split(/\s+/).map(operand => new Bun.Glob(operand));

  // `sha256sum` writes one row per operand that names a file, so an artifact covered by two
  // operands is checksummed twice (#2377) and one covered by no operand is missing entirely.
  const rowsPerArtifact = Object.fromEntries(
    releaseArtifacts.map(artifact => [
      artifact,
      operands.filter(operand => operand.match(artifact)).length,
    ])
  );

  expect(rowsPerArtifact).toEqual(
    Object.fromEntries(releaseArtifacts.map(artifact => [artifact, 1]))
  );
});

test('build job uploads the server and plugin assets for every release target', () => {
  const buildJob = workflow.match(/^  build:\n([\s\S]*?)(?=^  \S)/m)?.[1];
  if (buildJob === undefined) throw new Error('Missing release build job');
  const targets = [...buildJob.matchAll(/^ +target: (\S+)$/gm)].map(match => match[1]);
  const uploadPaths = buildJob.match(
    /uses: actions\/upload-artifact@[^\n]+\n\s+with:\n\s+name: [^\n]+\n\s+path: \|\n((?: {12}[^\n]+\n)+)/
  )?.[1];
  if (targets.length === 0 || uploadPaths === undefined) {
    throw new Error('Missing release build matrix or upload paths');
  }
  const paths = uploadPaths
    .trim()
    .split(/\s*\n\s*/)
    .map(pattern => new Bun.Glob(pattern));
  for (const target of targets) {
    for (const asset of [
      serverReleaseAsset(target),
      ...providerPluginAssets(target),
      ...providerCompanionAssets,
      ...otherPluginExecutables.map(executable => pluginReleaseAsset(executable, target)),
    ]) {
      expect(paths.some(pattern => pattern.match(`dist/${asset}`))).toBe(true);
    }
  }
});

test('the release publishes every asset `archon provider add` downloads', () => {
  const targets = [...workflow.matchAll(/^ +target: (\S+)$/gm)].map(match => match[1]);
  const releaseFiles = workflow.match(
    /- name: Create Release\n[\s\S]*?\n {10}files: \|\n((?: {12}[^\n]+\n)+)/
  )?.[1];
  if (targets.length === 0 || releaseFiles === undefined) {
    throw new Error('Missing release build matrix or Create Release files');
  }
  const patterns = releaseFiles
    .trim()
    .split(/\s*\n\s*/)
    .map(pattern => new Bun.Glob(pattern));
  for (const asset of [...targets.flatMap(providerPluginAssets), ...providerCompanionAssets]) {
    expect(patterns.some(pattern => pattern.match(`dist/${asset}`))).toBe(true);
  }
});
