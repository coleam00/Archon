/**
 * The install's trigger host, and the hosts the install drains, in one place.
 *
 * A start records the host that will admit it, and only a drain of that host admits it. So
 * the host this install records its own starts on (a hand start, a restart, a server start)
 * and the hosts its drains cover must come from one owner, or a start lands on a host
 * nothing here drains and waits forever. Every surface reads both from here: `pack
 * bindings`' default `--host`, the server's drain, CLI and server start recording, and
 * every CLI drain (a run end, a wake pass, `archon update`, a hold change).
 *
 * The id is persisted once, in `ARCHON_HOME/trigger-host.json`, because the machine's host
 * name is not stable: macOS reports `name.local` or `name` depending on the network, and a
 * container gets a new name on each start. When the file is created it takes the host this
 * install's trigger files name, when they name exactly one, so bindings and hand starts
 * share one queue per resource; else the machine's host name at that moment.
 * `ARCHON_TRIGGER_HOST` overrides the file and never creates it.
 *
 * `adoptedHostIds` lists the spellings of this machine's host name that an older engine
 * recorded hand and server starts on: it read the host name each time, and macOS reports
 * one name as `Name.local` or `name` over time. At creation it takes the host name then,
 * and every host a queued start was recorded on that is that name, or the chosen host, but
 * for case and a trailing `.local`, so those starts keep draining whichever spelling the first command
 * after an upgrade sees. Another machine's host is not adopted: on a shared database it
 * has another name, or it already collides with this one. An operator may remove an entry
 * once `archon trigger drain --host <id>` shows nothing queued there. A running server
 * reads the file at boot, so an edit takes effect at its restart.
 */
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { publishOnce } from '@archon/paths/publish-once';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { getTriggersPath, readTriggerFileHosts, type TriggerFileError } from './trigger-files';

/** What creating the file reads from the store: the hosts queued starts were recorded on. */
export type RecordedHostsStore = Pick<IResourceStartStore, 'listQueuedStartsOffHosts'>;

/** One host name as macOS spells it over time: without case or a trailing `.local`. */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/\.local$/, '');
}

// Not strict: a newer engine may add a key, and this one must still read the file.
const triggerHostFileSchema = z.object({
  hostId: z.string().trim().min(1),
  adoptedHostIds: z.array(z.string().trim().min(1)),
});
type TriggerHostFile = z.infer<typeof triggerHostFileSchema>;

export interface InstallTriggerHost extends TriggerHostFile {
  /** Where `hostId` came from, for an operator reading why this host was chosen. */
  from: 'ARCHON_TRIGGER_HOST' | 'trigger-host.json';
}

function readTriggerHostFile(path: string): TriggerHostFile | null {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  try {
    return triggerHostFileSchema.parse(JSON.parse(content));
  } catch (error) {
    // Choosing again could move the install to another host and strand its queued starts.
    throw new Error(
      `The trigger host file ${path} does not read (${(error as Error).message}). Repair it, or delete it to choose the host again; starts queued on the old host then need archon trigger drain --host <old host>.`,
      { cause: error }
    );
  }
}

/** Create the file (see the module comment); the first of concurrent writers wins. */
async function createTriggerHostFile(
  store: RecordedHostsStore,
  path: string,
  machineName: string
): Promise<TriggerHostFile> {
  const named = await readTriggerFileHosts(getTriggersPath());
  const [only, ...more] = named.hostIds;
  const chosenFrom = only !== undefined && more.length === 0 ? 'trigger files' : 'host name';
  const hostId = chosenFrom === 'trigger files' ? only : machineName;
  if (!hostId)
    throw new Error(
      "This machine's host name is empty, so no trigger host can be chosen. Set ARCHON_TRIGGER_HOST."
    );
  const recorded = (await store.listQueuedStartsOffHosts([hostId])).map(start => start.hostId);
  const file = {
    hostId,
    adoptedHostIds: [...new Set([machineName, ...recorded])].filter(
      id => id !== '' && id !== hostId && [machineName, hostId].map(nameKey).includes(nameKey(id))
    ),
  };
  if (publishOnce(path, `${JSON.stringify(file, null, 2)}\n`) === 'exists')
    return readTriggerHostFile(path) ?? file;
  createLogger('trigger-host').info({ ...file, chosenFrom, path }, 'trigger_host.persisted');
  return file;
}

/**
 * The host this install records its starts on, and the former ids it still drains. Creates
 * `trigger-host.json` on first use unless `ARCHON_TRIGGER_HOST` is set. Throws when the file
 * does not read: it is never chosen again silently.
 */
export async function installTriggerHost(
  store: RecordedHostsStore,
  env: NodeJS.ProcessEnv = process.env,
  machineName: () => string = hostname
): Promise<InstallTriggerHost> {
  const path = getTriggerHostPath();
  const pinned = env.ARCHON_TRIGGER_HOST?.trim();
  const file = readTriggerHostFile(path);
  if (pinned)
    return {
      hostId: pinned,
      adoptedHostIds: file?.adoptedHostIds ?? [],
      from: 'ARCHON_TRIGGER_HOST',
    };
  return {
    ...(file ?? (await createTriggerHostFile(store, path, machineName().trim()))),
    from: 'trigger-host.json',
  };
}

/**
 * The hosts a drain from this install covers, and the trigger files that did not read: the
 * install host, its adopted ids and the hosts the trigger files name. `executorHost` is the
 * `--host` of a `trigger execute` process, for its run end only: a drain of that host
 * handed it its run.
 */
export async function installHosts(
  store: RecordedHostsStore,
  executorHost?: string
): Promise<{ hostIds: string[]; failures: TriggerFileError[] }> {
  const install = await installTriggerHost(store);
  const named = await readTriggerFileHosts(getTriggersPath());
  return {
    hostIds: [
      ...new Set([
        ...(executorHost === undefined ? [] : [executorHost]),
        install.hostId,
        ...install.adoptedHostIds,
        ...named.hostIds,
      ]),
    ],
    failures: named.failures,
  };
}

/**
 * The hosts this install drains, for a reader that tells an operator what admits a waiting
 * start. A trigger file that does not read is reported by the drains.
 */
export async function drainedHosts(store: RecordedHostsStore): Promise<ReadonlySet<string>> {
  return new Set((await installHosts(store)).hostIds);
}
