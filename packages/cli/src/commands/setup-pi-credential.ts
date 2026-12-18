/**
 * Reconcile the Pi credential the user just chose with keys already configured
 * elsewhere, before setup writes anything.
 *
 * Archon applies a backend key from its env over Pi's own login (see
 * `applyPiEnvOverride` in the Pi provider), which reads every name Pi accepts for the
 * vendor and takes the first with a value. Choosing Pi's login therefore only takes
 * effect when none of them is set — not just the one name setup would write. A pasted
 * key, in turn, only lands in the env file when it replaces the value already there.
 * Setup asks in both cases and never removes a key the user did not agree to remove.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { cancel, confirm, isCancel, log, note, select } from '@clack/prompts';
import { parse as parseDotenv } from 'dotenv';
import {
  type ConfigFileScope,
  logConfigWarnings,
  readConfigFileAtSync,
} from '@archon/core/config/config-file';
import { getArchonConfigPath } from '@archon/paths';
import { otherScopeEnvPath } from './setup-env';
import { cancelSetup, exitSetup, type SetupConfig } from './setup-shared';

export interface PiCredentialTarget {
  scope: 'home' | 'project';
  force: boolean;
  repoPath: string;
  targetEnvPath: string;
}

/** A dotenv file's values, or none when the file does not exist. */
function readEnvFile(path: string): Record<string, string> {
  return existsSync(path) ? parseDotenv(readFileSync(path, 'utf8')) : {};
}

/**
 * A config file read through the config file schema, or undefined when it is missing or
 * does not load; the latter is reported.
 */
function readConfigFile(path: string, scope: ConfigFileScope): unknown {
  try {
    const read = readConfigFileAtSync(path, scope);
    if (read) logConfigWarnings(path, scope, read.warnings);
    return read?.config;
  } catch (error) {
    log.warning(
      `Could not load ${path} (${(error as Error).message}), so setup could not check it for a key.`
    );
    return undefined;
  }
}

/** Whether a value would act as a key: an empty or blank string does not. */
function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

/** The value at `path` + `envVar` in parsed config, or undefined when any level is missing. */
function configEnvValue(config: unknown, path: readonly string[], envVar: string): unknown {
  let node: unknown = config;
  for (const key of [...path, envVar]) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** One place a backend key can come from, and how to read one name out of it. */
interface KeyPlace {
  /** How the place is named in the warning; the env file setup writes names its path. */
  place: string;
  keyOf(name: string): unknown;
}

/**
 * Every place Archon's env can carry a backend key, each file read once. The target env
 * file is included: a fallback name saved there overrides Pi's login just as well, and
 * setup only ever writes the primary name, so it reports rather than rewrites that one.
 */
function keyPlaces(target: PiCredentialTarget, inheritedEnv: NodeJS.ProcessEnv): KeyPlace[] {
  const saved = readEnvFile(target.targetEnvPath);
  const otherEnvPath = otherScopeEnvPath(target.scope, target.repoPath);
  const otherPlaces: KeyPlace[] = [];
  if (otherEnvPath !== undefined) {
    const otherEnv = readEnvFile(otherEnvPath);
    otherPlaces.push({ place: otherEnvPath, keyOf: name => otherEnv[name] });
  }
  const homeConfigPath = getArchonConfigPath();
  const homeConfig = readConfigFile(homeConfigPath, 'global');
  const repoConfigPath = join(target.repoPath, '.archon', 'config.yaml');
  const repoConfig = readConfigFile(repoConfigPath, 'repo');
  return [
    { place: 'your shell environment', keyOf: name => inheritedEnv[name] },
    { place: target.targetEnvPath, keyOf: name => saved[name] },
    ...otherPlaces,
    {
      place: `assistants.pi.env in ${homeConfigPath}`,
      keyOf: name => configEnvValue(homeConfig, ['assistants', 'pi', 'env'], name),
    },
    { place: `env in ${repoConfigPath}`, keyOf: name => configEnvValue(repoConfig, ['env'], name) },
  ];
}

/**
 * Places where a name Pi accepts for the chosen backend is set and would win over Pi's
 * login. The name setup writes is skipped in the target env file, where the saved-key
 * flow owns it and offers to remove it; every other name is reported wherever it is set.
 */
export function externalPiKeySources(
  envVars: readonly string[],
  target: PiCredentialTarget,
  inheritedEnv: NodeJS.ProcessEnv
): string[] {
  const [written, ...fallbacks] = envVars;
  const places = keyPlaces(target, inheritedEnv);
  const sources: string[] = [];
  for (const { place, keyOf } of places) {
    if (place === target.targetEnvPath) continue;
    if (written !== undefined && nonEmpty(keyOf(written))) sources.push(place);
  }
  for (const name of fallbacks) {
    for (const { place, keyOf } of places) {
      if (nonEmpty(keyOf(name))) sources.push(`${name} in ${place}`);
    }
  }
  return sources;
}

function cancelUnchanged(): never {
  cancel('Setup cancelled. Existing configuration was not changed.');
  return exitSetup(0);
}

/** The key is in the file setup writes: remove it there, keep using it, or stop. */
async function resolveSavedKey(
  envVar: string,
  targetEnvPath: string
): Promise<{ replaceKeys: string[]; keepKey: boolean }> {
  const choice = await select({
    message: `${envVar} is set in ${targetEnvPath}, and Archon uses it instead of Pi's login. What should setup do?`,
    options: [
      {
        value: 'remove',
        label: `Remove ${envVar} from that file (a backup is saved)`,
        hint: `Anything else that reads ${envVar} from that file loses it too`,
      },
      { value: 'useKey', label: `Keep ${envVar} and use it instead of Pi's login` },
      { value: 'cancel', label: 'Cancel setup' },
    ],
  });
  if (isCancel(choice)) cancelSetup();
  if (choice === 'cancel') cancelUnchanged();
  if (choice === 'useKey') return { replaceKeys: [], keepKey: true };
  return { replaceKeys: [envVar], keepKey: false };
}

/** The key is somewhere setup does not write: say where, and continue only if the user agrees. */
async function confirmExternalKeys(sources: string[]): Promise<void> {
  note(
    `Archon will keep using the key set in:\n${sources.map(source => `  - ${source}`).join('\n')}\n\nIt does not change these, and it cannot see project env vars set in the Web UI or stored named credentials, which also take precedence.`,
    "Pi's login will not be used yet"
  );
  const proceed = await confirm({
    message: 'Continue setup anyway? Archon keeps using that key until you remove it.',
    initialValue: false,
  });
  if (isCancel(proceed) || !proceed) cancelUnchanged();
}

/** A pasted key replaces the saved one only if the user says so. */
async function confirmReplaceKey(envVar: string, targetEnvPath: string): Promise<string[]> {
  const replace = await confirm({
    message: `${envVar} in ${targetEnvPath} already has a different value. Replace it with the key you just entered? A backup is saved.`,
    initialValue: true,
  });
  if (isCancel(replace)) cancelSetup();
  if (replace) return [envVar];
  log.info(`Kept the existing ${envVar} in ${targetEnvPath}`);
  return [];
}

/**
 * Settle conflicts between the chosen Pi credential and keys already set. Returns the
 * keys whose saved values the env write must drop, so the new choice takes effect.
 */
export async function reconcilePiCredential(
  ai: SetupConfig['ai'],
  target: PiCredentialTarget,
  inheritedEnv: NodeJS.ProcessEnv
): Promise<string[]> {
  const envVar = ai.piApiKeyEnvVar;
  if (!ai.pi || !envVar) return [];
  // A fallback name is enough for Archon to keep using it over Pi's login, so the check
  // covers every name Pi accepts, not only the one setup writes.
  const envVars = ai.piApiKeyEnvVars?.length ? ai.piApiKeyEnvVars : [envVar];
  // --force rewrites the target file from scratch, so nothing saved there survives.
  const saved = target.force ? {} : readEnvFile(target.targetEnvPath);
  if (ai.piApiKey) {
    const prior = saved[envVar];
    return nonEmpty(prior) && prior.trim() !== ai.piApiKey
      ? confirmReplaceKey(envVar, target.targetEnvPath)
      : [];
  }
  if (!ai.piLogin) return [];
  if (nonEmpty(saved[envVar])) {
    const { replaceKeys, keepKey } = await resolveSavedKey(envVar, target.targetEnvPath);
    // Keeping the key means Pi's login is not used, so other keys no longer matter.
    if (keepKey) return [];
    await confirmExternalSources(envVars, target, inheritedEnv);
    return replaceKeys;
  }
  await confirmExternalSources(envVars, target, inheritedEnv);
  return [];
}

/** Look for the key outside the file setup writes, and stop unless the user agrees to go on. */
async function confirmExternalSources(
  envVars: readonly string[],
  target: PiCredentialTarget,
  inheritedEnv: NodeJS.ProcessEnv
): Promise<void> {
  const sources = externalPiKeySources(envVars, target, inheritedEnv);
  if (sources.length > 0) await confirmExternalKeys(sources);
}
