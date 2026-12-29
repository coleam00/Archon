/**
 * Where installed plugins live under `ARCHON_HOME/plugins`, and the one reader
 * for their receipts. The installer writes this layout and workflow discovery
 * reads it, so both go through these functions.
 *
 *   installed/<owner>/<repo>[/<path>]/receipt.json   one per plugin
 *   packs/<owner>/<repo>[/<path>]/<commit>/          a workflow pack's tree
 *
 * Pack trees sit outside `installed/` on purpose: a pack may contain a file
 * named `receipt.json`, and the receipt walk must never read one as a receipt.
 */
import { readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { z } from 'zod';
import { BUNDLED_IS_BINARY } from '@archon/paths';
import { isMaintainedProvider } from '@archon/provider-contract';
import {
  PROVIDER_PLUGIN_PROTOCOL,
  providerPluginDescriptorSchema,
} from '@archon/provider-contract/plugin/wire';
import {
  describeIssues,
  isPluginId,
  isMaintainedProviderPlugin,
  pluginExecutableFile,
  pluginReceiptSchema,
  providerReceiptSchema,
  type PluginReceipt,
} from './index';

const providerProtocolReceiptSchema = providerReceiptSchema.extend({
  descriptor: providerPluginDescriptorSchema.extend({ protocol: z.int().positive() }),
});

export const RECEIPT_FILE = 'receipt.json';

/** The folder that holds every installed plugin's receipt. */
export function installedPluginsPath(pluginsDir: string): string {
  return join(pluginsDir, 'installed');
}

export function receiptPath(pluginsDir: string, id: string): string {
  return join(installedPluginsPath(pluginsDir), ...id.split('/'), RECEIPT_FILE);
}

/** The installed tree of a workflow pack at one commit. */
export function packTreePath(pluginsDir: string, id: string, commit: string): string {
  return join(pluginsDir, 'packs', ...id.split('/'), commit);
}

/** A receipt file that could not be read, parsed or validated. */
export interface BrokenReceipt {
  /** `owner/repo[/path]`, from the receipt's directory under `installed/`. */
  id: string;
  file: string;
  /** Names the plugin or receipt file and why it cannot be used. */
  message: string;
  /** The repair the message names; absent when it names none. */
  fix?: string;
  cause?: unknown;
  unavailableReason?: 'provider-protocol';
  invalidLocation?: true;
  incompatibleProviderReceipt?: z.infer<typeof providerProtocolReceiptSchema>;
}

export interface ReceiptScan {
  receipts: PluginReceipt[];
  broken: BrokenReceipt[];
}

export function isOlderMaintainedProviderReceipt(
  provider: BrokenReceipt['incompatibleProviderReceipt'],
  fileName: string
): boolean {
  return (
    provider !== undefined &&
    provider.descriptor.protocol < PROVIDER_PLUGIN_PROTOCOL &&
    isMaintainedProvider(provider.descriptor.id) &&
    isMaintainedProviderPlugin(provider.id, provider.descriptor.id) &&
    provider.manifest.executable === `archon-provider-${provider.descriptor.id}` &&
    provider.files.some(file => file.path === fileName)
  );
}

/**
 * Every receipt, sorted by path. An unreadable or invalid receipt throws
 * rather than being skipped: skipping it would make an installed plugin
 * silently disappear, or let a second install claim its files.
 */
export async function readReceipts(pluginsDir: string): Promise<PluginReceipt[]> {
  const { receipts, broken } = await scanReceipts(pluginsDir);
  if (broken.length > 0) throw new Error(broken[0].message, { cause: broken[0].cause });
  return receipts;
}

/** Every receipt file, sorted, as its path under `installedPluginsPath`. */
export function receiptEntries(pluginsDir: string): string[] {
  const root = installedPluginsPath(pluginsDir);
  // Existence is checked on its own: on Windows, Bun's recursive readdir reports a
  // missing directory as EINVAL rather than ENOENT, which would turn "nothing
  // installed" into an error on every install that never ran `archon plugin`.
  try {
    statSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(entry => basename(entry) === RECEIPT_FILE)
    .sort();
}

/**
 * Every receipt, sorted by path, with the broken ones returned beside the valid
 * ones. Runtime loaders report and skip broken receipts; plugin commands decide
 * per command what a broken receipt blocks, including executable ownership.
 */
export async function scanReceipts(pluginsDir: string): Promise<ReceiptScan> {
  const root = installedPluginsPath(pluginsDir);
  const receipts: PluginReceipt[] = [];
  const broken: BrokenReceipt[] = [];
  for (const entry of receiptEntries(pluginsDir)) {
    const file = join(root, entry);
    const id = dirname(entry).split(sep).join('/');
    const result = await readReceipt(file, id, pluginsDir);
    if ('message' in result) {
      broken.push({ id, file, ...result });
    } else {
      receipts.push(result);
    }
  }
  return { receipts, broken };
}

/** The receipt, or the message saying why it cannot be used. */
async function readReceipt(
  file: string,
  id: string,
  pluginsDir: string
): Promise<PluginReceipt | Omit<BrokenReceipt, 'id' | 'file'>> {
  let contents: string;
  try {
    contents = await readFile(file, 'utf8');
  } catch (error) {
    return {
      message: `Cannot read plugin receipt ${file}: ${(error as Error).message}`,
      cause: error,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch {
    return { message: `Invalid JSON in plugin receipt ${file}` };
  }
  const parsed = pluginReceiptSchema.safeParse(raw);
  if (parsed.success) return locationProblem(parsed.data.id, id, file) ?? parsed.data;
  const provider = providerProtocolReceiptSchema.safeParse(raw);
  if (provider.success && provider.data.descriptor.protocol !== PROVIDER_PLUGIN_PROTOCOL) {
    return (
      locationProblem(provider.data.id, id, file) ??
      incompatibleProviderReceipt(provider.data, id, pluginsDir)
    );
  }
  return { message: `Invalid plugin receipt ${file}: ${describeIssues(parsed.error)}` };
}

/**
 * Why a receipt is not where its id says it lives, or undefined when it is. Paths are built
 * from a receipt's id, so only a receipt whose id is a plugin id and names its own directory
 * is loaded.
 */
function locationProblem(
  receiptId: string,
  id: string,
  file: string
): Omit<BrokenReceipt, 'id' | 'file'> | undefined {
  if (!isPluginId(id)) {
    return { message: `Invalid plugin receipt location ${file}: expected owner/repo[/path]` };
  }
  if (receiptId !== id) {
    return {
      invalidLocation: true,
      message: `Invalid plugin receipt location ${file}: receipt ID ${receiptId} does not match directory ID ${id}`,
    };
  }
  return undefined;
}

function incompatibleProviderReceipt(
  provider: z.infer<typeof providerProtocolReceiptSchema>,
  id: string,
  pluginsDir: string
): Omit<BrokenReceipt, 'id' | 'file'> {
  const descriptor = provider.descriptor;
  const maintained =
    isMaintainedProvider(descriptor.id) && isMaintainedProviderPlugin(id, descriptor.id);
  const command = maintained
    ? `archon provider add ${descriptor.id}`
    : `archon plugin update ${id}`;
  const fileName = pluginExecutableFile(provider.manifest, process.platform);
  const executable = join(pluginsDir, fileName);
  const upgradeable = isOlderMaintainedProviderReceipt(provider, fileName);
  const remove = `archon plugin remove ${id}`;
  const retry = `If ${executable} exists, move it aside before retrying. Run: ${command}`;
  const [fix, repair] =
    maintained && !BUNDLED_IS_BINARY
      ? [
          remove,
          `Source checkouts run maintained providers from source. Remove this obsolete receipt: ${remove}`,
        ]
      : upgradeable
        ? [
            command,
            `Run: ${command}. Validated older receipts allow direct replacement; ambiguous file ownership can still require moving the executable aside.`,
          ]
        : [retry, retry];
  return {
    unavailableReason: 'provider-protocol',
    incompatibleProviderReceipt: provider,
    fix,
    message: `Plugin unavailable: ${id} (provider '${descriptor.id}') uses protocol ${descriptor.protocol}, but this Archon requires protocol ${PROVIDER_PLUGIN_PROTOCOL}. ${repair}`,
  };
}
