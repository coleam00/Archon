import { SLACK_PLUGIN } from '@archon/adapters/retired-adapters';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  chatReceiptSchema,
  isBinaryReceipt,
  isChatReceipt,
  pluginExecutableFile,
  type ChatReceipt,
  type PluginReceipt,
} from '@archon/plugin-manifest';
import { isOlderRelease } from '@archon/plugin-manifest/release';
import { receiptPath, scanReceipts, type BrokenReceipt } from '@archon/plugin-manifest/store';
import type { PluginEnvironment } from '@archon/core/plugins/common';
import { installBinaryPlugin } from '@archon/core/plugins/binary';
import { parsePluginRef } from '@archon/core/plugins/source';
import { withPluginMutationLock } from '@archon/core/plugins/mutation-lock';
import { hasInterruptedChange, PluginRecoveryError } from '@archon/core/plugins/publish';

export const IMAGE_SLACK_PLUGIN = SLACK_PLUGIN.installSource;

/**
 * Install the image's Slack plugin, or bring an older copy of it up to the image's version.
 * The plugin follows the image as it follows a release binary in `archon update`. A receipt
 * does not say who chose its version, so an older one an operator installed is updated too.
 * A newer copy, a tag that is not a version and a Slack plugin from another source stay.
 */
export async function provisionImageSlack(
  bundleDir: string,
  env: PluginEnvironment
): Promise<void> {
  // Taking the lock undoes a change that an earlier start or command left unfinished. Without one
  // the lock is not taken: a working Slack starts also while a plugin command runs.
  if (await hasInterruptedChange(env.pluginsDir)) {
    await withPluginMutationLock(env.pluginsDir, () => Promise.resolve());
  }
  const installed = await verifiedSlack((await scanReceipts(env.pluginsDir)).receipts, env);
  if (!installed) {
    await withPluginMutationLock(env.pluginsDir, async () => {
      const { receipts, broken } = await scanReceipts(env.pluginsDir);
      const existing = await verifiedSlack(receipts, env);
      if (existing) return logRetained(existing);
      const brokenSlack = broken.find(entry => entry.id === IMAGE_SLACK_PLUGIN);
      if (brokenSlack) throw new Error(`Cannot provision Slack: ${brokenSlack.message}`);
      const bundle = await readBundle(bundleDir);
      if (receipts.some(entry => entry.id === bundle.id)) {
        throw new Error(
          `${bundle.id} is installed with a different kind or platform; remove it before provisioning Slack`
        );
      }
      await installFromBundle(bundleDir, bundle, receipts, broken, undefined, env);
      console.log(
        `[archon] Provisioned Slack because Slack token configuration is present: ${bundle.id}@${bundle.tag} (commit ${bundle.commit})`
      );
    });
    return;
  }
  if (installed.id !== IMAGE_SLACK_PLUGIN) return logRetained(installed);
  // The installed copy is verified and works, so a failed update must not stop the server, unless
  // that copy could not be put back. The next start then tries again.
  try {
    const bundle = await readBundle(bundleDir);
    if (!isOlderRelease(installed.tag, bundle.tag)) return logRetained(installed);
    await withPluginMutationLock(env.pluginsDir, async () => {
      const { receipts, broken } = await scanReceipts(env.pluginsDir);
      const current = await verifiedSlack(receipts, env);
      if (current?.id !== installed.id || current.tag !== installed.tag)
        throw new Error('another plugin command changed it during the start');
      await installFromBundle(bundleDir, bundle, receipts, broken, current, env);
    });
  } catch (error) {
    if (error instanceof PluginRecoveryError) throw error;
    console.error(
      `[archon] Slack was not updated and stays at ${installed.id}@${installed.tag}: ${(error as Error).message}`
    );
  }
}

/** The one installed Slack plugin, whatever its source, once its file matches its receipt. */
async function verifiedSlack(
  receipts: PluginReceipt[],
  env: PluginEnvironment
): Promise<ChatReceipt | undefined> {
  const installed = receipts
    .filter(isChatReceipt)
    .filter(entry => entry.descriptor.id === SLACK_PLUGIN.id);
  if (installed.length > 1) throw new Error('Multiple installed chat plugins claim Slack');
  const existing = installed[0];
  if (existing) await verifyInstalledSlack(existing, receipts, env.pluginsDir);
  return existing;
}

function logRetained({ id, tag, commit }: ChatReceipt): void {
  console.log(
    `[archon] Slack token configuration is present; retained ${id}@${tag} (commit ${commit})`
  );
}

/** The receipt of the image's Slack plugin, checked to describe that plugin and nothing else. */
async function readBundle(bundleDir: string): Promise<ChatReceipt> {
  const bundle = chatReceiptSchema.parse(
    JSON.parse(await readFile(receiptPath(bundleDir, IMAGE_SLACK_PLUGIN), 'utf8'))
  );
  if (
    bundle.id !== IMAGE_SLACK_PLUGIN ||
    bundle.descriptor.id !== SLACK_PLUGIN.id ||
    bundle.manifest.executable !== 'archon-chat-slack'
  ) {
    throw new Error('Image bundle must describe the image-provided Slack plugin');
  }
  return bundle;
}

async function installFromBundle(
  bundleDir: string,
  bundle: ChatReceipt,
  receipts: PluginReceipt[],
  broken: readonly BrokenReceipt[],
  previous: ChatReceipt | undefined,
  env: PluginEnvironment
): Promise<void> {
  const executable = pluginExecutableFile(bundle.manifest, process.platform);
  const file = bundle.files[0];
  if (bundle.files.length !== 1 || file?.path !== executable) {
    throw new Error('Image Slack receipt must own exactly its executable');
  }
  const report = await installBinaryPlugin(
    parsePluginRef(`${bundle.id}@${bundle.tag}`),
    { kind: 'chat', manifest: bundle.manifest, tag: bundle.tag, commit: bundle.commit },
    receipts,
    broken,
    previous,
    env,
    async () => [
      {
        path: executable,
        bytes: await readFile(join(bundleDir, executable)),
        sha256: file.sha256,
        label: executable,
        digestSource: 'the image bundle receipt',
      },
    ],
    bundle.descriptor
  );
  for (const line of report) console.log(line);
}

async function verifyInstalledSlack(
  existing: ChatReceipt,
  receipts: PluginReceipt[],
  pluginsDir: string
): Promise<void> {
  const executable = pluginExecutableFile(existing.manifest, process.platform);
  const file = existing.files.find(entry => entry.path === executable);
  if (!file) throw new Error(`Slack receipt ${existing.id} does not own its executable`);
  const otherOwner = receipts.find(
    entry =>
      entry.id !== existing.id &&
      isBinaryReceipt(entry) &&
      entry.files.some(owned => owned.path === executable)
  );
  if (otherOwner) throw new Error(`Slack executable also belongs to ${otherOwner.id}`);
  const bytes = await readFile(join(pluginsDir, executable));
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error(
      `Installed Slack executable does not match receipt ${existing.id}; run archon plugin update ${existing.id} or archon plugin remove ${existing.id}`
    );
  }
}
