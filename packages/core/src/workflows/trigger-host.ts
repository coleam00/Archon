/**
 * The trigger host this machine serves when nothing else names one.
 *
 * `archon pack bindings` writes bindings for this host when `--host` is left out, and the
 * server drains this host. Both read it here, so a default setup writes bindings for the
 * host its server drains. `ARCHON_TRIGGER_HOST` pins the host: set it when the machine's
 * host name is unstable (a macOS `.local` name that follows the network, a container ID)
 * or when several machines share one database and two could report the same host name.
 */
import { hostname } from 'node:os';

export interface TriggerHost {
  hostId: string;
  /** Where the ID came from, for an operator reading why this host was chosen. */
  from: 'ARCHON_TRIGGER_HOST' | "this machine's host name";
}

export function defaultTriggerHost(env: NodeJS.ProcessEnv = process.env): TriggerHost {
  const pinned = env.ARCHON_TRIGGER_HOST?.trim();
  if (pinned) return { hostId: pinned, from: 'ARCHON_TRIGGER_HOST' };
  const name = hostname().trim();
  if (!name)
    throw new Error(
      "This machine's host name is empty, so no trigger host can be chosen. Set ARCHON_TRIGGER_HOST."
    );
  return { hostId: name, from: "this machine's host name" };
}
