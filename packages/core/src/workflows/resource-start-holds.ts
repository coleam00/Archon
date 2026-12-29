/**
 * How a host pass meets the holds (`keepingHolds`): whether the install hold keeps the whole
 * pass, and whether a hold keeps one binding's start before it is claimed. Admission decides
 * again under its lock; these reads only save a pass work it would throw away. A pass also
 * removes each condition it finds met, before it starts anything.
 */
import { createLogger } from '@archon/paths';
import { INSTALL_HOLD_ID, type Hold, type Holds } from '@archon/workflows/schemas/hold';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { ResourceStartHost } from './resource-start-host';

const log = createLogger('resource-start-host');

/**
 * The holds a host pass reads once, or null when the install hold keeps every start: it is set
 * and no allow excepts it. The pass then prepares and drains nothing: its bindings stay pending
 * and its requests queued until the withdrawal. Otherwise each binding and request is decided on its
 * own (`skipHeldBinding`, `resourceStartOccupancy`).
 */
export async function passHolds(host: ResourceStartHost): Promise<Holds | null> {
  const holds = await withoutMetHolds(host, await host.deps.store.listHolds());
  const install = holds.holds.find(hold => hold.id === INSTALL_HOLD_ID);
  if (install === undefined || holds.allows.length > 0) return holds;
  // Debug, not info: a server takes a pass every few seconds for as long as the hold lasts.
  log.debug({ hostId: host.hostId, setAt: install.setAt }, 'resource_start.held');
  return null;
}

/** `read` without the conditions that are met, which this removes for good. Nothing else ends one. */
async function withoutMetHolds(host: ResourceStartHost, read: Holds): Promise<Holds> {
  const isMet = (hold: Hold): boolean => hold.until?.read.answer === 'met';
  if (!read.holds.some(isMet)) return read;
  const lifted = (await host.deps.store.liftMetHolds()).map(hold => hold.id);
  if (lifted.length > 0)
    log.info({ hostId: host.hostId, holdIds: lifted }, 'resource_start.conditions_met');
  return { ...read, holds: read.holds.filter(hold => !lifted.includes(hold.id)) };
}

/**
 * Whether a hold keeps the binding's start, read before it is claimed so a held start is not
 * prepared and thrown away on every pass. Its project is its checkout's and its item its key's
 * there. The read is advisory: admission decides again under its lock once the start is
 * prepared (`completeStartBindingPreparation`), so a checkout whose project does not resolve
 * here is prepared, and refused or held there.
 */
export async function skipHeldBinding(
  host: ResourceStartHost,
  holds: Holds,
  projectKeyOf: (cwd: string) => Promise<string | null>,
  receiptId: string,
  intent: ResourceStartBindingIntent
): Promise<boolean> {
  if (holds.holds.length === 0) return false;
  let projectKey: string | null;
  try {
    projectKey = await projectKeyOf(intent.launch.cwd);
  } catch (error) {
    log.debug({ err: error as Error, receiptId }, 'resource_start.held_project_unresolved');
    return false;
  }
  const itemKey =
    intent.itemKey ?? (await host.deps.store.getStartReceipt(receiptId))?.itemKey ?? null;
  const keeping = await host.deps.store.holdsKeeping({ projectKey, itemKey });
  if (keeping.length > 0)
    log.debug({ receiptId, holdIds: keeping.map(hold => hold.id) }, 'resource_start.binding_held');
  return keeping.length > 0;
}
