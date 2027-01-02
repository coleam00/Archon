/**
 * Install a `forge`, `provider` or `chat` plugin: its executable and any companion
 * files its manifest declares come from the release assets, are checked against the
 * release's checksums.txt and land in the plugins directory beside its receipt.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  isMaintainedProviderPlugin,
  maintainedProviderPluginId,
  pluginCompanionAssets,
  pluginInstalledFiles,
  pluginReleaseAsset,
  isBinaryReceipt,
  isProviderReceipt,
  isChatReceipt,
  pluginReceiptSchema,
  type ProviderManifest,
  type BinaryReceipt,
  type PluginReceipt,
} from '@archon/plugin-manifest';
import {
  receiptPath,
  RECEIPT_FILE,
  isOlderMaintainedProviderReceipt,
  type BrokenReceipt,
} from '@archon/plugin-manifest/store';
import { inspectProviderPlugin } from '../providers/inspect-provider-plugin';
import { processProviderRegistration } from '../providers/process-registration';
import {
  assertProviderRegistrationAllowed,
  isMaintainedProvider,
  MAINTAINED_PROVIDER_IDS,
  providerVersionMismatchMessage,
} from '@archon/provider-contract';
import { PROVIDER_PLUGIN_PROTOCOL } from '@archon/provider-contract/plugin/wire';
import {
  PluginProtocolMismatchError,
  type ProviderPluginDescriptor,
} from '@archon/provider-contract/plugin';
import {
  RESERVED_CHAT_PLATFORMS,
  type ChatPluginDescriptor,
} from '@archon/chat-contract/descriptor';
import { maintainedDescriptors } from '@archon/providers';
import { describePluginCheckFailure } from '@archon/paths/plugin-process';
import { bunTarget } from '@archon/paths/release-asset';
import type { PluginRef, ResolvedBinarySource } from './source';
import { downloadVerifiedAsset, githubRelease } from './github-release';
import { PluginCheckError } from '../inspect-plugin';
import { inspectChatPlugin } from '../platforms/inspect-chat-plugin';
import { changeInstalledFiles, mutationWorkPath } from './publish';
import {
  assertCompatible,
  brokenReceiptNote,
  pathExists,
  stagingName,
  type PluginEnvironment,
} from './common';

async function inspectInstallableProvider(
  stagedBinary: string,
  manifest: ProviderManifest,
  receipts: readonly PluginReceipt[],
  id: string,
  version: string
): Promise<ProviderPluginDescriptor> {
  const descriptor = await inspectProviderPlugin(stagedBinary);
  if (manifest.executable !== `archon-provider-${descriptor.id}`) {
    throw new Error(`Provider plugin ${id}: descriptor id must match ${manifest.executable}`);
  }
  const providerId = descriptor.id;
  const maintained = isMaintainedProvider(providerId);
  if (maintained && !isMaintainedProviderPlugin(id, providerId)) {
    throw new Error(
      `Provider '${descriptor.id}' installs only from ${maintainedProviderPluginId(providerId)}. Nothing was installed.`
    );
  }
  if (maintained && descriptor.version !== version) {
    throw new Error(providerVersionMismatchMessage(descriptor.id, descriptor.version, version));
  }
  const registration = processProviderRegistration(descriptor, [stagedBinary]);
  // Maintained ids stay reserved whether this host runs them from source or from receipts.
  const reserved = MAINTAINED_PROVIDER_IDS.filter(entry => entry !== descriptor.id).map(entry =>
    processProviderRegistration(maintainedDescriptors[entry], [stagedBinary])
  );
  const installed = receipts.filter(isProviderReceipt).filter(receipt => receipt.id !== id);
  // The receipts on disk, not this process's registry: a server has the version it replaces loaded.
  const registrations = [
    ...reserved,
    ...installed.map(receipt => processProviderRegistration(receipt.descriptor, [stagedBinary])),
  ];
  assertProviderRegistrationAllowed(registration, registrations);
  return descriptor;
}

async function inspectInstallableChat(
  stagedBinary: string,
  receipts: readonly PluginReceipt[],
  id: string
): Promise<ChatPluginDescriptor> {
  const descriptor = await inspectChatPlugin(stagedBinary);
  const owner =
    RESERVED_CHAT_PLATFORMS.get(descriptor.id) ??
    receipts.find(
      receipt =>
        isChatReceipt(receipt) && receipt.id !== id && receipt.descriptor.id === descriptor.id
    )?.id;
  if (owner) throw new Error(`Chat platform ${descriptor.id}: ${id} collides with ${owner}`);
  return descriptor;
}

interface BinaryPluginArtifact {
  /** The file it installs as in the plugins directory. */
  path: string;
  bytes: Uint8Array;
  sha256: string;
  label: string;
  digestSource: string;
}

/** The plugin's executable for this platform and each companion file, from the release. */
export async function downloadBinary(
  ref: PluginRef,
  source: ResolvedBinarySource,
  env: PluginEnvironment
): Promise<BinaryPluginArtifact[]> {
  const { tag, manifest } = source;
  const platform = env.platform ?? process.platform;
  const release = githubRelease(`${ref.owner}/${ref.repo}`, tag, env.githubUrl);
  const [executableFile] = pluginInstalledFiles(manifest, platform);
  const files: [path: string, asset: string][] = [
    [
      executableFile,
      pluginReleaseAsset(manifest.executable, bunTarget(platform, env.arch ?? process.arch)),
    ],
    ...pluginCompanionAssets(manifest),
  ];
  const artifacts: BinaryPluginArtifact[] = [];
  for (const [path, asset] of files) {
    // Verified against checksums.txt already; the digest is what the receipt records.
    const bytes = await downloadVerifiedAsset(release, asset);
    artifacts.push({
      path,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      label: asset,
      digestSource: `checksums.txt of release ${tag}`,
    });
  }
  return artifacts;
}

export function canUpgradeProvider(
  id: string,
  fileName: string,
  broken: readonly BrokenReceipt[]
): boolean {
  const self = broken.find(entry => entry.id === id)?.incompatibleProviderReceipt;
  if (!isOlderMaintainedProviderReceipt(self, fileName)) return false;
  return broken.every(entry => {
    if (entry.id === id) return true;
    const peer = entry.incompatibleProviderReceipt;
    return (
      peer !== undefined &&
      peer.descriptor.protocol < PROVIDER_PLUGIN_PROTOCOL &&
      !peer.files.some(file => file.path.toLowerCase() === fileName.toLowerCase())
    );
  });
}

/** Refuse a target another plugin owns, or one that may belong to a plugin whose receipt is broken. */
async function assertTargetClaimable(
  ref: PluginRef,
  fileName: string,
  target: string,
  receipts: readonly PluginReceipt[],
  broken: readonly BrokenReceipt[]
): Promise<void> {
  const owner = receipts.find(
    receipt => isBinaryReceipt(receipt) && receipt.files.some(f => f.path === fileName)
  );
  if (owner && owner.id !== ref.id) {
    throw new Error(
      `${target} belongs to ${owner.id}. Remove it first: archon plugin remove ${owner.id}`
    );
  }
  if (owner || !(await pathExists(target))) return;
  if (canUpgradeProvider(ref.id, fileName, broken)) {
    const competingOwner = receipts.find(
      receipt =>
        receipt.id !== ref.id &&
        isBinaryReceipt(receipt) &&
        receipt.files.some(file => file.path.toLowerCase() === fileName.toLowerCase())
    );
    if (competingOwner) {
      throw new Error(
        `${target} belongs to ${competingOwner.id}. Remove it first: archon plugin remove ${competingOwner.id}`
      );
    }
    return;
  }
  // Preserve sole broken-self repair when no other receipt could own the target.
  // The target is inside pluginsDir: executable names cannot contain separators.
  const others = broken.filter(entry => entry.id !== ref.id);
  if (others.length > 0) {
    throw new Error(
      `${target} exists and may belong to a plugin whose receipt cannot be read, so nothing was installed. Delete ${target} by hand if no plugin owns it, or repair first:\n${others.map(brokenReceiptNote).join('\n')}`
    );
  }
  if (!broken.some(entry => entry.id === ref.id)) {
    throw new Error(
      `${target} exists but was not installed by archon plugin. Move or delete it, then retry.`
    );
  }
}

/** The artifact's sha256, once it matches the digest its source published. */
function verifiedDigest({ bytes, sha256, label, digestSource }: BinaryPluginArtifact): string {
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== sha256) {
    throw new Error(
      `${label} does not match ${digestSource} (expected ${sha256}, got ${digest}). Nothing was installed.`
    );
  }
  return digest;
}

/** The descriptor a staged provider or chat executable reports, checked against what is installed. */
async function inspectStagedBinary(
  stagedBinary: string,
  manifest: ResolvedBinarySource['manifest'],
  receipts: readonly PluginReceipt[],
  id: string,
  archonVersion: string
): Promise<ProviderPluginDescriptor | ChatPluginDescriptor | undefined> {
  if (manifest.kind === 'provider') {
    return inspectInstallableProvider(stagedBinary, manifest, receipts, id, archonVersion);
  }
  if (manifest.kind === 'chat') return inspectInstallableChat(stagedBinary, receipts, id);
  return undefined;
}

/**
 * A failed check as the install reports it: by the plugin's name, because the staged file the
 * check names is removed. Any other refusal keeps its text.
 */
function installRefusal(name: string, error: unknown): unknown {
  if (error instanceof PluginCheckError) {
    return new Error(
      `Plugin ${name} ${describePluginCheckFailure(error.failure)}. Nothing was installed.`
    );
  }
  if (error instanceof PluginProtocolMismatchError) {
    return new Error(
      `Plugin ${name}: ${error.detail}. Nothing was installed. Choose a release of the plugin that speaks protocol ${error.hostProtocol}, or update Archon if the plugin is newer.`
    );
  }
  return error;
}

/**
 * Installs what `acquire` gives; returns what it did, a line each. Call it under the plugin
 * mutation lock, which owns the folder the files are staged in.
 */
export async function installBinaryPlugin(
  ref: PluginRef,
  source: ResolvedBinarySource,
  receipts: PluginReceipt[],
  broken: readonly BrokenReceipt[],
  previous: BinaryReceipt | undefined,
  env: PluginEnvironment,
  acquire: () => Promise<BinaryPluginArtifact[]>,
  expectedChatDescriptor?: ChatPluginDescriptor
): Promise<string[]> {
  const { tag, commit, manifest } = source;
  const name = `${ref.id}@${tag}`;
  assertCompatible(name, manifest, env.archonVersion);
  const platform = env.platform ?? process.platform;
  // The executable first, then the manifest's companion files.
  const files = pluginInstalledFiles(manifest, platform);
  const [executable, ...companions] = files;
  await assertTargetClaimable(ref, executable, join(env.pluginsDir, executable), receipts, broken);
  // A broken receipt's repair allowances cover the executable it was written for. An
  // existing companion is replaced only when a readable receipt of this plugin owns it,
  // so a file copied in by hand is refused rather than overwritten.
  for (const file of companions) {
    await assertTargetClaimable(ref, file, join(env.pluginsDir, file), receipts, []);
  }

  const artifacts = await acquire();
  const acquired = artifacts.map(artifact => artifact.path);
  if (!isDeepStrictEqual(acquired, files)) {
    throw new Error(
      `${ref.id}: got ${acquired.join(', ')} but its manifest installs ${files.join(', ')}. Nothing was installed.`
    );
  }
  const digests = artifacts.map(verifiedDigest);

  const stage = (file: string): string => join(mutationWorkPath(env.pluginsDir), stagingName(file));
  const staged = files.map(file => ({ from: stage(file), to: join(env.pluginsDir, file) }));
  const stagedBinary = staged[0].from;
  for (const [index, artifact] of artifacts.entries()) {
    await writeFile(staged[index].from, artifact.bytes);
  }
  await chmod(stagedBinary, 0o755);
  const descriptor = await inspectStagedBinary(
    stagedBinary,
    manifest,
    receipts,
    ref.id,
    env.archonVersion
  ).catch((error: unknown) => {
    throw installRefusal(name, error);
  });
  if (expectedChatDescriptor && !isDeepStrictEqual(descriptor, expectedChatDescriptor)) {
    throw new Error(`Chat plugin ${ref.id}: initialized descriptor does not match image receipt`);
  }
  const receipt = pluginReceiptSchema.parse({
    schemaVersion: 1,
    id: ref.id,
    manifest,
    tag,
    commit,
    installedAt: new Date().toISOString(),
    files: files.map((path, index) => ({ path, sha256: digests[index] })),
    ...(descriptor ? { descriptor } : {}),
  });
  const stagedReceipt = { from: stage(RECEIPT_FILE), to: receiptPath(env.pluginsDir, ref.id) };
  await writeFile(stagedReceipt.from, `${JSON.stringify(receipt, null, 2)}\n`);
  await mkdir(dirname(stagedReceipt.to), { recursive: true });
  await changeInstalledFiles(env.pluginsDir, {
    leaving: (previous?.files ?? []).map(file => join(env.pluginsDir, file.path)),
    staged: [...staged, stagedReceipt],
  });

  const from = `github.com/${ref.owner}/${ref.repo} ${tag} (commit ${commit})`;
  return [
    previous
      ? `Updated ${ref.id}: ${previous.tag} (commit ${previous.commit}) -> ${from}`
      : `Installed ${ref.id} from ${from}`,
    ...staged.map((file, index) => `  ${file.to}  sha256 ${digests[index]}`),
    `  This runs code published by ${ref.owner}.`,
  ];
}
