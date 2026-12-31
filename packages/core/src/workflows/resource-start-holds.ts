/**
 * How a host pass meets the holds (`keepingHolds`): whether the install hold keeps the whole
 * pass, and whether a hold keeps one binding's start before it is claimed. Admission decides
 * again under its lock; these reads only save a pass work it would throw away. A pass also
 * removes each condition it finds met, before it starts anything.
 */
import { createLogger, storageKeyToRecord } from '@archon/paths';
import { INSTALL_HOLD_ID, isMetCondition, type Holds } from '@archon/workflows/schemas/hold';
import type { ResourceStartBindingIntent } from '@archon/workflows/schemas/resource-start';
import type { StartBindingInspection } from '@archon/workflows/resource-start-store';
import type { ResourceStartHost } from './resource-start-host';
import { startProject } from './start-project';
import { type BindingIdentity, recordUnclaimed } from './unprepared-start';

const log = createLogger('resource-start-host');

/**
 * What a pass read of the holds when it began, or the fault that kept it from reading them:
 * nothing is claimed or admitted then, and each pending start stores that fault as its reason.
 */
export type PassHolds = Holds | { fault: unknown };

/**
 * The holds a host pass reads once, or null when the install hold keeps every start: it is set
 * and no allow excepts it. The pass then prepares and drains nothing: its bindings stay pending
 * and its requests queued until the withdrawal. Otherwise each binding and request is decided on its
 * own (`claimUnheld`, `resourceStartOccupancy`).
 */
export async function passHolds(host: ResourceStartHost): Promise<PassHolds | null> {
  let holds: Holds;
  try {
    holds = await withoutMetHolds(host, await host.deps.store.listHolds());
  } catch (fault) {
    return { fault };
  }
  const install = holds.holds.find(hold => hold.id === INSTALL_HOLD_ID);
  if (install === undefined || holds.allows.length > 0) return holds;
  // Debug, not info: a server takes a pass every few seconds for as long as the hold lasts.
  log.debug({ hostId: host.hostId, setAt: install.setAt }, 'resource_start.held');
  return null;
}

/** `read` without the conditions that are met, which this removes for good. Nothing else ends one. */
async function withoutMetHolds(host: ResourceStartHost, read: Holds): Promise<Holds> {
  if (!read.holds.some(isMetCondition)) return read;
  const lifted = (await host.deps.store.liftMetHolds()).map(hold => hold.id);
  if (lifted.length > 0)
    log.info({ hostId: host.hostId, holdIds: lifted }, 'resource_start.conditions_met');
  return { ...read, holds: read.holds.filter(hold => !lifted.includes(hold.id)) };
}

/**
 * Whether a hold keeps the binding's start, read before it is claimed so a held start is not
 * prepared and thrown away on every pass. Its project is `startProject`'s and its item its key's
 * there. The read is advisory: admission decides again under its lock once the start is
 * prepared (`completeStartBindingPreparation`), so a checkout whose project does not resolve
 * here is prepared, and refused or held there.
 */
async function skipHeldBinding(
  host: ResourceStartHost,
  holds: Holds,
  projectKeyOf: (cwd: string) => Promise<string | null>,
  { receiptId, codebaseId, intent }: PendingStart
): Promise<boolean> {
  if (holds.holds.length === 0) return false;
  let projectKey: string | null;
  try {
    const registered = async (id: string): Promise<string | null> => {
      const project = await host.deps.store.getProjectIdentity(id);
      return project && storageKeyToRecord(project);
    };
    projectKey = await startProject(
      registered,
      projectKeyOf
    )({ codebaseId, cwd: intent.launch.cwd });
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

/** A pending binding whose intent reads. */
export type PendingStart = StartBindingInspection & { intent: ResourceStartBindingIntent };

/**
 * Claim a start no hold keeps; false for a held one and for another process's. A fault is
 * stored on the start and thrown.
 */
export async function claimUnheld(
  host: ResourceStartHost,
  holds: PassHolds,
  projectKeyOf: (cwd: string) => Promise<string | null>,
  start: PendingStart,
  identity: BindingIdentity
): Promise<boolean> {
  const { store } = host.deps;
  try {
    if ('fault' in holds) throw holds.fault;
    if (await skipHeldBinding(host, holds, projectKeyOf, start)) return false;
    return await store.claimStartBindingPreparation(identity);
  } catch (error) {
    await recordUnclaimed(store, start, identity, error);
    throw error;
  }
}
