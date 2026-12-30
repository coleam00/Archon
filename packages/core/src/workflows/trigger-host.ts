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
 * `ARCHON_TRIGGER_HOST` overrides the file's `hostId` for every reader; a file first created
 * under it takes the pinned host and adopts nothing.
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
 *
 * `fileHostIds` lists every host a trigger file in this home, or an event binding of a source
 * this install observes, has named (`rememberFileHosts`), kept after the file is gone: a start
 * waiting on that host is still drained here, and one a run caused is refused on its item
 * because its binding was removed, instead of launching with the intent of a binding that no
 * longer exists. An event binding's host never becomes `hostId`. Nothing removes an entry; the
 * operator releases a host under the rule for adopted ids, and a host a file still names comes
 * back at the next read. Older engines read the file without it and never rewrite it.
 */
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createLogger } from '@archon/paths';
import { getTriggerHostPath } from '@archon/paths/archon-paths';
import { isMissingPathError } from '@archon/paths/missing-path';
import { publishOnce } from '@archon/paths/publish-once';
import { replaceFile } from '@archon/paths/replace-file';
import type { IResourceStartStore } from '@archon/workflows/resource-start-store';
import { readObservedBindingHosts } from './event-files';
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
  // Optional: a file written before it was kept reads, and gains it at the next read.
  fileHostIds: z.array(z.string().trim().min(1)).optional(),
});
type TriggerHostFile = z.infer<typeof triggerHostFileSchema>;

export interface InstallTriggerHost extends Required<TriggerHostFile> {
  /** Where `hostId` came from, for an operator reading why this host was chosen. */
  from: 'ARCHON_TRIGGER_HOST' | 'trigger-host.json';
}

/** The file as this engine reads it, and as written: a rewrite keeps a newer engine's keys. */
interface TriggerHostDocument {
  file: TriggerHostFile;
  written: Record<string, unknown>;
}

function readTriggerHostDocument(path: string): TriggerHostDocument | null {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
  try {
    const written = z.record(z.string(), z.unknown()).parse(JSON.parse(content));
    return { file: triggerHostFileSchema.parse(written), written };
  } catch (error) {
    // Choosing again could move the install to another host and strand its queued starts.
    throw new Error(
      `The trigger host file ${path} does not read (${(error as Error).message}). Repair it, or delete it to choose the host again; starts queued on the old host then need archon trigger drain --host <old host>.`,
      { cause: error }
    );
  }
}

function readTriggerHostFile(path: string): TriggerHostFile | null {
  return readTriggerHostDocument(path)?.file ?? null;
}

/**
 * Create the file (see the module comment) from the hosts the trigger files name now; the
 * first of concurrent writers wins. Under `ARCHON_TRIGGER_HOST` (`pinned`) it takes the pinned
 * host and adopts nothing: every start this install recorded was on the pin.
 */
async function createTriggerHostFile(
  store: RecordedHostsStore,
  path: string,
  machineName: string,
  named: readonly string[],
  pinned?: string
): Promise<TriggerHostFile> {
  if (pinned)
    return publishTriggerHostFile(
      path,
      { hostId: pinned, adoptedHostIds: [], fileHostIds: [...named] },
      'ARCHON_TRIGGER_HOST'
    );
  const [only, ...more] = named;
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
    fileHostIds: [...named],
  };
  return publishTriggerHostFile(path, file, chosenFrom);
}

function publishTriggerHostFile(
  path: string,
  file: TriggerHostFile,
  chosenFrom: string
): TriggerHostFile {
  if (publishOnce(path, `${JSON.stringify(file, null, 2)}\n`) === 'exists')
    return readTriggerHostFile(path) ?? file;
  createLogger('trigger-host').info({ ...file, chosenFrom, path }, 'trigger_host.persisted');
  return file;
}

/**
 * The host already chosen for this install: the `ARCHON_TRIGGER_HOST` pin, else the one
 * `trigger-host.json` keeps, else null. Writes nothing. Throws when the file does not read,
 * under the pin too.
 */
function chosenTriggerHost(env: NodeJS.ProcessEnv = process.env): InstallTriggerHost | null {
  const file = readTriggerHostFile(getTriggerHostPath());
  const pinned = env.ARCHON_TRIGGER_HOST?.trim();
  if (pinned)
    return {
      hostId: pinned,
      adoptedHostIds: file?.adoptedHostIds ?? [],
      fileHostIds: file?.fileHostIds ?? [],
      from: 'ARCHON_TRIGGER_HOST',
    };
  return file && { ...file, fileHostIds: file.fileHostIds ?? [], from: 'trigger-host.json' };
}

/**
 * The host this install records its starts on, and the other ids it still drains. Creates
 * `trigger-host.json` on first use unless `ARCHON_TRIGGER_HOST` is set, and otherwise never
 * writes it (`rememberFileHosts` does). Throws when the file does not read: it is
 * never chosen again silently.
 */
export async function installTriggerHost(
  store: RecordedHostsStore,
  env: NodeJS.ProcessEnv = process.env,
  machineName: () => string = hostname
): Promise<InstallTriggerHost> {
  const chosen = chosenTriggerHost(env);
  if (chosen) return chosen;
  const named = await readTriggerFileHosts(getTriggersPath());
  const file = await createTriggerHostFile(
    store,
    getTriggerHostPath(),
    machineName().trim(),
    named.hostIds
  );
  return { ...file, fileHostIds: file.fileHostIds ?? [], from: 'trigger-host.json' };
}

/**
 * Add every host the trigger files and the bindings of observing event sources name now to
 * `fileHostIds`, creating `trigger-host.json` when it is missing, from the trigger files alone,
 * under `ARCHON_TRIGGER_HOST` too, where it takes the pinned host: the pin still decides the
 * host every reader records on, and the file keeps the hosts. Writes only when a host is new,
 * by a rename, so a reader never sees half a file. Two writers adding different hosts at once
 * can lose one; the next read adds it again while a file names it. Returns the trigger files
 * that did not read. Throws, naming the file, when it does not read or cannot be written.
 */
export async function rememberFileHosts(
  store: RecordedHostsStore,
  env: NodeJS.ProcessEnv = process.env,
  machineName: () => string = hostname
): Promise<{ failures: TriggerFileError[] }> {
  const named = await readTriggerFileHosts(getTriggersPath());
  const bound = await readObservedBindingHosts();
  const path = getTriggerHostPath();
  const document = readTriggerHostDocument(path) ?? {
    file: await createTriggerHostFile(
      store,
      path,
      machineName().trim(),
      named.hostIds,
      env.ARCHON_TRIGGER_HOST?.trim()
    ),
    written: {},
  };
  const kept = document.file.fileHostIds ?? [];
  const now = new Set([...named.hostIds, ...bound]);
  const added = [...now].filter(id => !kept.includes(id));
  if (added.length > 0 || document.file.fileHostIds === undefined) {
    const content = { ...document.written, ...document.file, fileHostIds: [...kept, ...added] };
    try {
      replaceFile(path, `${JSON.stringify(content, null, 2)}\n`, { permissions: 'owner-only' });
    } catch (error) {
      throw new Error(
        `The trigger host file ${path} could not be written (${(error as Error).message}).`,
        { cause: error }
      );
    }
    createLogger('trigger-host').info({ added, path }, 'trigger_host.file_hosts_remembered');
  }
  return { failures: named.failures };
}

/** The hosts this install drains, as `trigger-host.json` keeps them. */
function keptHosts(install: InstallTriggerHost): string[] {
  return [...serverDrainedHosts(install), ...install.fileHostIds];
}

/**
 * The hosts a drain from this install covers, and judges a removed trigger file on, with the
 * trigger files that did not read: the install host, its adopted ids and every host a trigger
 * file or a binding of an observing event source has named (`rememberFileHosts`, which this
 * read keeps current). `executorHost` is the `--host` of a `trigger execute` process, for its
 * run end only: a drain of that host handed it its run.
 */
export async function installHosts(
  store: RecordedHostsStore,
  executorHost?: string
): Promise<{ hostIds: string[]; failures: TriggerFileError[] }> {
  const { failures } = await rememberFileHosts(store);
  const install = await installTriggerHost(store);
  return {
    hostIds: [
      ...new Set([...(executorHost === undefined ? [] : [executorHost]), ...keptHosts(install)]),
    ],
    failures,
  };
}

/**
 * The hosts `archon serve` drains: the install's trigger host and the ids it adopted. The other
 * hosts its trigger files name are drained by CLI run ends and wake passes.
 */
export function serverDrainedHosts({
  hostId,
  adoptedHostIds,
}: Pick<InstallTriggerHost, 'hostId' | 'adoptedHostIds'>): [string, ...string[]] {
  return [hostId, ...adoptedHostIds];
}

/**
 * The hosts this install drains, for a reader that tells an operator what admits a waiting
 * start. A trigger file that does not read is reported by the drains.
 */
export async function drainedHosts(store: RecordedHostsStore): Promise<ReadonlySet<string>> {
  return new Set((await installHosts(store)).hostIds);
}

/** The hosts this install drains, as far as they can be known now. */
export interface KnownDrainedHosts {
  hostIds: ReadonlySet<string>;
  /** False only when the triggers directory cannot be listed: its files may name other hosts. */
  complete: boolean;
}

/**
 * `drainedHosts` for the attention queue, which still lists everything else while the triggers
 * directory cannot be listed. The hosts are then the ones `trigger-host.json` keeps, which this
 * does not write, and `complete` is false: a host outside them may be one only an unlisted file
 * names. The queue's `unread_trigger_files` item reports the directory. Any other fault throws.
 */
export async function knownDrainedHosts(store: RecordedHostsStore): Promise<KnownDrainedHosts> {
  try {
    return { hostIds: await drainedHosts(store), complete: true };
  } catch (error) {
    // This read throws only when the directory cannot be listed; a broken file is one of its failures.
    const listed = await readTriggerFileHosts(getTriggersPath()).then(
      () => true,
      () => false
    );
    if (listed) throw error;
  }
  const chosen = chosenTriggerHost();
  return { hostIds: new Set(chosen ? keptHosts(chosen) : []), complete: false };
}

/**
 * Whether this install drains host `hostId`. The trigger files are read only for a host
 * `trigger-host.json` does not keep yet, so a known host is answered while they cannot be read.
 */
export async function drainsHere(store: RecordedHostsStore, hostId: string): Promise<boolean> {
  return (
    keptHosts(await installTriggerHost(store)).includes(hostId) ||
    (await drainedHosts(store)).has(hostId)
  );
}
