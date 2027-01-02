import type { IWorkflowStore } from '@archon/workflows/store';
import { reusableCheckouts } from '@archon/workflows/checkout-keys';
import {
  ISOLATION_ENV_ID_METADATA_KEY,
  isContainerRun,
} from '@archon/workflows/schemas/run-metadata';
import {
  CHECKOUT_HANDOFF_METADATA_KEY,
  checkoutHandoffRunMetadataSchema,
} from '@archon/workflows/schemas/resource-start';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { captureCodebaseRegistered, storageKeyToRecord, isPathInside } from '@archon/paths';
import {
  createFileWorkflowStore,
  commit,
  readJson,
  recoverBeforeRead,
  listRuns,
  FileStoreUnsupportedError,
} from '@archon/workflows/file-store';
import {
  isTerminalRunStatus,
  RESUMABLE_WORKFLOW_STATUSES,
  ownedWorktreeSchema,
  type WorkflowRun,
} from '@archon/workflows/schemas/workflow-run';
import { InProcessWorkflowEngine } from '@archon/workflows/in-process-engine';
import {
  ISOLATION_PROVIDER_TYPES,
  ISOLATION_WORKFLOW_TYPES,
  ENVIRONMENT_STATUSES,
  WORKTREE_REGISTRATION_ID,
  WorktreeRegistrationChangedError,
  runHolder,
  sameWorktreeRegistration,
  type CheckoutHolder,
  type CheckoutRemoval,
  type CheckoutRemovalLease,
  type IsolationEnvironmentRow,
} from '@archon/isolation/types';
import { userRowSchema, identityPlatformSchema } from '../schemas/user';
import { codebaseRowSchema, codebaseUpdateFields, type Codebase } from '../schemas/codebase';
import {
  findRemoteOwner,
  assertProjectRegistrationAvailable,
} from '../services/registration-remote';
import { installRemoteAliases } from '../services/remote-aliases';
import { projectsByKey } from '../db/codebase-project-key';
import { assertAbsoluteDefaultCwd, defaultCwdKey, isSameDefaultCwd } from '../db/codebase-path';
import type { IWorkflowHostStore, WorkflowHost } from './host-store';
import { loadResourceCapacities } from '../config/concurrency-config';
import { completedRunWorktreeDeps, createWorkflowDeps } from './store-adapter';
import type { WorktreeOwnershipReaders } from '../services/cleanup/run-worktree';
import { createWorkflowOperations } from '../operations/workflow-operations';
import { requestDetachedRunStop } from '../services/run-owner-stop';
import { runOwnerLossWatch } from '../services/run-attention-watch';
import { attentionQueueSource, watchSource } from '../operations/attention-queue';
import { isRunOwnedByThisProcess, probeRunOwner } from '../services/run-live-owner';
import { createEndedOffBranch } from './ended-checkout';

const worktreeReferenceSchema = ownedWorktreeSchema.pick({ envId: true }).loose();
const codebasesSchema = z.array(
  codebaseRowSchema.extend({
    // Absent in a store an older version wrote.
    storage_key: codebaseRowSchema.shape.storage_key.default(null),
    created_at: z.coerce.date(),
    updated_at: z.coerce.date(),
    envVars: z.record(z.string(), z.string()).default({}),
  })
);
export const isolationSchema = z.array(
  z.object({
    id: z.string(),
    codebase_id: z.string(),
    workflow_type: z.enum(ISOLATION_WORKFLOW_TYPES),
    workflow_id: z.string(),
    provider: z.enum(ISOLATION_PROVIDER_TYPES),
    working_path: z.string(),
    branch_name: z.string(),
    status: z.enum(ENVIRONMENT_STATUSES),
    created_at: z.coerce.date(),
    created_by_platform: z.string().nullable(),
    created_by_user_id: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
  })
);
const fileUserSchema = userRowSchema.extend({
  created_at: z.coerce.date(),
  updated_at: z.coerce.date(),
  platform: identityPlatformSchema,
  platform_user_id: z.string(),
});
/**
 * The file host's registered codebases as on disk, without recovery or the store lock:
 * the host reads through it after recovering, and an inspection reads it as is.
 */
export async function readFileHostCodebases(
  root: string
): Promise<z.infer<typeof codebasesSchema>> {
  const rows = codebasesSchema.parse((await readJson(join(root, 'host/codebases.json'))) ?? []);
  for (const row of rows) assertAbsoluteDefaultCwd(row.default_cwd, row.name);
  return rows;
}

/**
 * A host over the file store at `root`. Whether the install's configuration allows a file store
 * is for the caller that opens the install's own to check (`assertFileStoreConfiguration`).
 */
export async function createFileWorkflowHost(
  root: string,
  /** Wraps the store every part of the host shares, before any part captures it. */
  wrapStore: <S extends IWorkflowStore>(store: S) => Promise<S> = async store => store
): Promise<WorkflowHost> {
  async function users(): Promise<z.infer<typeof fileUserSchema>[]> {
    return z.array(fileUserSchema).parse((await readJson(join(root, 'host/users.json'))) ?? []);
  }
  const codebases = () => readFileHostCodebases(root);
  async function environments(): Promise<IsolationEnvironmentRow[]> {
    return isolationSchema.parse((await readJson(join(root, 'host/isolation.json'))) ?? []);
  }
  async function readCodebases(): Promise<z.infer<typeof codebasesSchema>> {
    await recoverBeforeRead(root);
    return codebases();
  }
  async function readPublicCodebases(): Promise<Codebase[]> {
    return (await readCodebases()).map(row => codebaseRowSchema.parse(row));
  }
  async function readEnvironments(): Promise<IsolationEnvironmentRow[]> {
    await recoverBeforeRead(root);
    return environments();
  }
  async function updateCodebase(id: string, change: (row: Codebase) => void): Promise<void> {
    await commit(root, [], async () => {
      const rows = await codebases();
      const row = rows.find(row => row.id === id);
      if (!row) throw new Error(`Codebase ${id} not found`);
      change(row);
      assertAbsoluteDefaultCwd(row.default_cwd, row.name);
      row.updated_at = new Date();
      return { result: undefined, changes: { documents: { 'host/codebases.json': rows } } };
    });
  }
  const unsupported = (capability: string) => async (): Promise<never> => {
    throw new FileStoreUnsupportedError(capability);
  };
  const records: IWorkflowHostStore = {
    codebases: {
      getCodebase: async id => (await readPublicCodebases()).find(row => row.id === id) ?? null,
      // Unlike the database, this fails on a relative stored path: the store refuses one on
      // every write and validates the whole document on every read, so it lists none.
      listCodebaseClaims: async () =>
        (await readPublicCodebases()).sort((a, b) => a.name.localeCompare(b.name)),
      findCodebaseByDefaultCwd: async cwd =>
        (await readPublicCodebases())
          .filter(row => isSameDefaultCwd(row.default_cwd, cwd))
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())[0] ?? null,
      findCodebaseByPathPrefix: async cwd =>
        (await readPublicCodebases())
          .filter(row =>
            isPathInside(defaultCwdKey(row.default_cwd), defaultCwdKey(cwd), {
              includeRoot: true,
              lexical: true,
            })
          )
          .sort((a, b) => resolve(b.default_cwd).length - resolve(a.default_cwd).length)[0] ?? null,
      findCodebaseByRepoUrl: async url => {
        const remoteAliases = await installRemoteAliases(url);
        return findRemoteOwner(await readPublicCodebases(), url, remoteAliases);
      },
      withRegistrationLock: work =>
        commit(root, [], async () => {
          // Not `readPublicCodebases`: its recovery takes the lock this holds.
          const registered = (await codebases()).map(row => codebaseRowSchema.parse(row));
          return { result: await work(registered), changes: {} };
        }),
      createCodebase: async (input, options) => {
        assertAbsoluteDefaultCwd(input.default_cwd, input.name);
        const row = {
          id: randomUUID(),
          ...input,
          repository_url: input.repository_url ?? null,
          default_branch: input.default_branch ?? null,
          ai_assistant_type: input.ai_assistant_type ?? null,
          kind: input.kind ?? 'repo',
          storage_key: storageKeyToRecord({ ...input, storage_key: null }),
          commands: {},
          envVars: {},
          created_at: new Date(),
          updated_at: new Date(),
        };
        // Read before the store lock: it can start plugin processes. A folder owns no remote.
        const remoteAliases =
          row.kind === 'folder' ? {} : await installRemoteAliases(row.repository_url);
        await commit(root, [], async () => {
          const registered = await codebases();
          await assertProjectRegistrationAvailable(row, registered, remoteAliases);
          await options?.place?.();
          return {
            result: undefined,
            changes: { documents: { 'host/codebases.json': [...registered, row] } },
          };
        });
        captureCodebaseRegistered();
        return codebaseRowSchema.parse(row);
      },
      updateCodebase: (target, input) =>
        updateCodebase(target.id, row => {
          for (const field of codebaseUpdateFields) {
            const value = input[field];
            if (value !== undefined) Object.assign(row, { [field]: value });
          }
        }),
    },
    users: {
      getUserById: async id => {
        await recoverBeforeRead(root);
        const row = (await users()).find(row => row.id === id);
        return row ? userRowSchema.parse(row) : null;
      },
      findUserByPlatformIdentity: async (platform, id) => {
        await recoverBeforeRead(root);
        const row = (await users()).find(
          row => row.platform === platform && row.platform_user_id === id
        );
        return row ? userRowSchema.parse(row) : null;
      },
      findOrCreateUserByPlatformIdentity: (platform, id, displayName) =>
        commit(root, [], async () => {
          const rows = await users();
          const prior = rows.find(row => row.platform === platform && row.platform_user_id === id);
          if (prior) return { result: userRowSchema.parse(prior), changes: {} };
          const row = fileUserSchema.parse({
            id: randomUUID(),
            platform,
            platform_user_id: id,
            display_name: displayName ?? null,
            email: null,
            role: userRowSchema.shape.role.enum.member,
            created_at: new Date(),
            updated_at: new Date(),
          });
          return {
            result: userRowSchema.parse(row),
            changes: { documents: { 'host/users.json': [...rows, row] } },
          };
        }),
    },
    conversations: {
      getConversationById: unsupported('conversations'),
      bindConversationCheckout: unsupported('conversations'),
    },
    messages: { addMessage: unsupported('messages') },
    isolation: {
      getById: async id => (await readEnvironments()).find(row => row.id === id) ?? null,
      findActiveByWorkflow: async (codebase, type, id) =>
        (await readEnvironments()).find(
          row =>
            row.codebase_id === codebase &&
            row.workflow_type === type &&
            row.workflow_id === id &&
            row.status === 'active'
        ) ?? null,
      create: input =>
        commit(root, [], async () => {
          const rows = await environments();
          const prior = rows.find(
            row =>
              row.codebase_id === input.codebase_id &&
              row.workflow_type === input.workflow_type &&
              row.workflow_id === input.workflow_id &&
              row.status === 'active'
          );
          const row: IsolationEnvironmentRow = {
            ...input,
            id: prior?.id ?? randomUUID(),
            provider: input.provider ?? 'worktree',
            created_by_platform: input.created_by_platform ?? null,
            created_by_user_id: prior
              ? prior.created_by_user_id
              : (input.created_by_user_id ?? null),
            metadata: {
              ...input.metadata,
              ...((input.provider ?? 'worktree') === 'worktree'
                ? { [WORKTREE_REGISTRATION_ID]: randomUUID() }
                : {}),
            },
            status: 'active',
            created_at: new Date(),
          };
          return {
            result: row,
            changes: {
              documents: { 'host/isolation.json': [...rows.filter(row => row !== prior), row] },
            },
          };
        }),
      updateMetadata: (id, metadata, observed) =>
        commit(root, [], async () => {
          const rows = await environments();
          const row = rows.find(row => row.id === id);
          if (!row) throw new Error(`Isolation environment ${id} not found`);
          if (observed && (row.status !== 'active' || !sameWorktreeRegistration(row, observed))) {
            throw new Error(`Worktree ${id} changed during adoption; inspect it and retry`);
          }
          row.metadata = { ...row.metadata, ...metadata };
          return { result: undefined, changes: { documents: { 'host/isolation.json': rows } } };
        }),
      updateStatus: (id, status) =>
        commit(root, [], async () => {
          const rows = await environments();
          const row = rows.find(row => row.id === id && row.provider === 'container');
          if (!row) throw new Error(`Container environment ${id} not found`);
          row.status = status;
          return { result: undefined, changes: { documents: { 'host/isolation.json': rows } } };
        }),
      // The file store records no start bindings or asks, so nothing is ever promised.
      readCheckoutHolder: async (id, options = {}) =>
        options.handoffOnly
          ? null
          : fileCheckoutHolder(
              (await environments()).find(row => row.id === id),
              id,
              await listRuns(root),
              options.excludeRunId
            ),
      // Holders are read under the whole-store lock that also covers `remove`, so no run
      // moves while the checkout is removed. `release` does not apply here: the file store
      // has no cleanup sweep that settles a failed run, so a failed run always holds.
      withCheckoutRemoval: <T>(
        observed: IsolationEnvironmentRow,
        lease: CheckoutRemovalLease,
        remove: (markDestroyed: () => Promise<void>) => Promise<T>
      ) =>
        commit<CheckoutRemoval<T>>(root, 'all', async runs => {
          const rows = await environments();
          const row = rows.find(row => row.id === observed.id);
          if (!row || row.status !== 'active' || !sameWorktreeRegistration(row, observed)) {
            throw new WorktreeRegistrationChangedError(observed.id);
          }
          const holder = lease.force ? null : fileCheckoutHolder(row, row.id, [...runs.values()]);
          if (holder) return { result: { kind: 'held', holder }, changes: {} };
          const result = await remove(async () => {
            row.status = 'destroyed';
          });
          return {
            result: { kind: 'claimed', result },
            changes: { documents: { 'host/isolation.json': rows } },
          };
        }),
      countActiveByCodebase: async id => (await records.isolation.listByCodebase(id)).length,
      listActive: async () => (await readEnvironments()).filter(row => row.status === 'active'),
      listByCodebase: async id =>
        (await readEnvironments())
          .filter(row => row.codebase_id === id && row.status === 'active')
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime()),
      findActiveByBranchName: async (id, branch) =>
        (await records.isolation.listByCodebase(id)).find(row => row.branch_name === branch) ??
        null,
      findLatestByCodebaseAndWorkingPath: async (id, path, before) =>
        (await readEnvironments())
          .filter(
            row => row.codebase_id === id && row.working_path === path && row.created_at <= before
          )
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())[0] ?? null,
    },
  };
  const store = await wrapStore(
    await createFileWorkflowStore({
      root,
      getCodebase: id => records.codebases.getCodebase(id),
      getProjectByKey: async key =>
        projectsByKey(await records.codebases.listCodebaseClaims()).get(key) ?? null,
      resourceCapacity: async resource => (await loadResourceCapacities()).get(resource),
      listReusableCheckouts: async () =>
        reusableCheckouts((await environments()).filter(row => row.status === 'active')),
      isCheckoutReleased: async (run, path) => {
        const rows = await environments();
        if (
          isContainerRun(run) &&
          rows.some(
            row =>
              row.provider === 'container' &&
              row.id === run.metadata[ISOLATION_ENV_ID_METADATA_KEY] &&
              row.status !== 'active'
          )
        )
          return true;
        const matching = rows.filter(
          row =>
            row.provider === 'worktree' &&
            row.codebase_id === run.codebase_id &&
            row.working_path === (run.working_path ?? path)
        );
        return matching.length > 0 && matching.every(row => row.status !== 'active');
      },
      getCodebaseEnvVars: async id =>
        (await readCodebases()).find(row => row.id === id)?.envVars ?? {},
    })
  );
  const worktreeReaders: WorktreeOwnershipReaders = {
    getCodebase: id => records.codebases.getCodebase(id),
    // A file home has no conversations, so none keeps a checkout.
    isConversationCheckout: async () => false,
  };
  const deps: ReturnType<typeof createWorkflowDeps> = {
    ...createWorkflowDeps(store, 'files'),
    completedRunWorktree: completedRunWorktreeDeps(async () => ({
      cleanup: await import('../services/cleanup/run-worktree'),
      store: records.isolation,
      readers: worktreeReaders,
    })),
    endedOffBranch: createEndedOffBranch({
      findEnvironmentByPath: (codebaseId, path, before) =>
        records.isolation.findLatestByCodebaseAndWorkingPath(codebaseId, path, before),
    }),
  };
  return {
    records,
    deps,
    engine: new InProcessWorkflowEngine(deps, {
      ...watchSource(attentionQueueSource(store, records.isolation)),
      ownerLoss: runOwnerLossWatch(store),
    }),
    operations: createWorkflowOperations({
      releaseRunResources: deps.releaseRunResources,
      store,
      hostStore: records,
      getUserRole: async () => undefined,
      requestDetachedRunStop,
      isRunOwnedByThisProcess,
      probeRunOwner,
      reclaimRunWorktree: async (run, isolation) =>
        (await import('../services/cleanup/run-worktree')).reclaimRunWorktree(
          run,
          isolation,
          worktreeReaders
        ),
      reclaimContainerEnv: async (id, isolation) =>
        (await import('../services/cleanup/containers')).reclaimContainerEnv(id, isolation),
    }),
  };
}

/**
 * The file store's checkout holder: the newest run that can still act on environment
 * `envId`'s checkout, through its metadata, its creation proof, or the checkout path. As
 * in the database read, a run started on a hand-off from such a run holds it too, before
 * its lane records an environment of its own. The file store has no items, asks or start
 * bindings, so runs are its only holders.
 */
function fileCheckoutHolder(
  env: IsolationEnvironmentRow | undefined,
  envId: string,
  runs: readonly WorkflowRun[],
  excludeRunId?: string
): CheckoutHolder | null {
  const ownsEnv = (row: WorkflowRun): boolean =>
    row.metadata[ISOLATION_ENV_ID_METADATA_KEY] === envId ||
    worktreeReferenceSchema.safeParse(row.metadata.owned_worktree).data?.envId === envId ||
    (row.codebase_id === env?.codebase_id && row.working_path === env?.working_path);
  const handedOwner = (row: WorkflowRun): boolean => {
    const from = checkoutHandoffRunMetadataSchema.safeParse(
      row.metadata[CHECKOUT_HANDOFF_METADATA_KEY]
    ).data?.runId;
    const source = from === undefined ? undefined : runs.find(run => run.id === from);
    return source !== undefined && ownsEnv(source);
  };
  const owner = [...runs]
    .sort((a, b) => b.started_at.getTime() - a.started_at.getTime())
    .find(
      row =>
        row.id !== excludeRunId &&
        (!isTerminalRunStatus(row.status) || RESUMABLE_WORKFLOW_STATUSES.includes(row.status)) &&
        (ownsEnv(row) || handedOwner(row))
    );
  return owner ? runHolder(owner) : null;
}
