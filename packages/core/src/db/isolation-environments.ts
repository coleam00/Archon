/**
 * Database operations for isolation environments
 */
import { getRegisteredPlatformPolicies } from '../platforms/registry';
import { pool, getDialect, getDatabaseType } from './connection';
import type { WorkflowRunStatus } from '@archon/workflows/schemas/workflow-run';
import {
  WORKTREE_REGISTRATION_ID,
  WORKTREE_REMOVAL_OWNER,
  WorktreeRegistrationChangedError,
  WorktreeRemovalInProgressError,
} from '@archon/isolation/types';
import type {
  IsolationEnvironmentRow,
  IsolationWorkflowType,
  IIsolationStore,
  CreateEnvironmentParams,
} from '@archon/isolation';
import { createLogger } from '@archon/paths';
import { normalizeMetadata } from './workflow-run-normalization';
import { emptyMetadataStoredAs, observedMetadataJson } from '@archon/isolation/types';
import {
  currentProcessOwner,
  isOwnerProvablyGone,
  parseProcessOwner,
} from '@archon/paths/process-owner';
import { toHydratedTimestamp } from './timestamps';
import { readWorkflowRunStatus } from './workflow-run-status';
import { assertAbsoluteDefaultCwd } from './codebase-path';
import { ACTIVE_CONTAINER_ENVIRONMENT_PREDICATE } from './isolation-environment-predicates';
import {
  liveRunOwnerSql,
  SETTLEABLE_WORKFLOW_STATUSES,
  type FailedRunRelease,
} from './isolation-env-users';
export type { FailedRunRelease } from './isolation-env-users';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('db.isolation-environments');
  return cachedLog;
}

/**
 * Normalize an isolation-environment row so it matches the
 * `IsolationEnvironmentRow` type's promise for every consumer, regardless of
 * dialect. SQLite stores `metadata` as TEXT (a JSON string, `JSON.stringify`'d
 * on write) while Postgres returns a parsed JSONB object — so the raw SQLite row
 * hands back a STRING, which makes the typed `Record<string, unknown>` a lie on
 * SQLite. That lie once leaked a container during Phase B smoke testing:
 * `destroy()` read `metadata.containerName` off the string as `undefined` and
 * silently skipped `docker rm`. Parsing here at the store boundary makes the type
 * TRUE, so no downstream reader has to re-guard the shape. A stored value that is not
 * an object (corrupt text, JSON null, an array) is logged and normalized to `{}` — the
 * read stays resilient (one bad row must not
 * break `isolation list`/cleanup for all rows), while the destructive path
 * (container `destroy()`) still throws loudly when the resulting object lacks the
 * fields it needs. The same boundary hydrates `created_at`: SQLite stores it as
 * zone-less UTC TEXT that JavaScript parses as LOCAL time, so staleness math like
 * cleanup's `isEnvironmentStale` shifts every environment's computed age by the
 * host's UTC offset (older-looking east of UTC, younger west) without
 * re-anchoring. Mirrors `normalizeWorkflowRun` in workflows.ts.
 */
function normalizeEnvironmentRow<T extends IsolationEnvironmentRow>(row: T): T {
  const stored: unknown = row.metadata;
  row.metadata = normalizeMetadata(stored, { envId: row.id });
  // {} also stands for every stored value that is not an object; registration checks need
  // which. Text that does not parse records nothing, so such a row is never proven unchanged.
  if (Object.keys(row.metadata).length === 0) {
    const parsed = parsedStoredMetadata(stored);
    if (parsed !== undefined) row.metadata = emptyMetadataStoredAs(parsed.value);
  }
  if (typeof row.created_at === 'string') row.created_at = toHydratedTimestamp(row.created_at);
  return row;
}

/** The stored metadata as a JSON value (SQL NULL as null); undefined for unparseable text. */
function parsedStoredMetadata(stored: unknown): { value: unknown } | undefined {
  if (typeof stored !== 'string' || getDatabaseType() !== 'sqlite')
    return { value: stored ?? null };
  try {
    return { value: JSON.parse(stored) as unknown };
  } catch {
    return undefined;
  }
}

type EnvironmentWithCodebasePath = IsolationEnvironmentRow & {
  codebase_default_cwd: string;
  codebase_name: string;
};

type EnvironmentWithCodebase = EnvironmentWithCodebasePath & {
  codebase_repository_url: string | null;
};

function normalizeEnvironmentWithCodebase<T extends EnvironmentWithCodebasePath>(row: T): T {
  assertAbsoluteDefaultCwd(row.codebase_default_cwd, row.codebase_name);
  return normalizeEnvironmentRow(row);
}

/**
 * Get an isolation environment by UUID
 */
export async function getById(id: string): Promise<IsolationEnvironmentRow | null> {
  const result = await pool.query<IsolationEnvironmentRow>(
    'SELECT * FROM remote_agent_isolation_environments WHERE id = $1',
    [id]
  );
  const row = result.rows[0];
  return row ? normalizeEnvironmentRow(row) : null;
}

/**
 * Find an active isolation environment by workflow identity
 */
export async function findActiveByWorkflow(
  codebaseId: string,
  workflowType: IsolationWorkflowType,
  workflowId: string
): Promise<IsolationEnvironmentRow | null> {
  const result = await pool.query<IsolationEnvironmentRow>(
    `SELECT * FROM remote_agent_isolation_environments
     WHERE codebase_id = $1 AND workflow_type = $2 AND workflow_id = $3 AND status = 'active'`,
    [codebaseId, workflowType, workflowId]
  );
  const row = result.rows[0];
  return row ? normalizeEnvironmentRow(row) : null;
}

export async function listActive(): Promise<readonly IsolationEnvironmentRow[]> {
  const result = await pool.query<IsolationEnvironmentRow>(
    "SELECT * FROM remote_agent_isolation_environments WHERE status = 'active'"
  );
  return result.rows.map(normalizeEnvironmentRow);
}

/**
 * Find all active environments for a codebase
 */
export async function listByCodebase(
  codebaseId: string
): Promise<readonly IsolationEnvironmentRow[]> {
  const result = await pool.query<IsolationEnvironmentRow>(
    `SELECT * FROM remote_agent_isolation_environments
     WHERE codebase_id = $1 AND status = 'active'
     ORDER BY created_at DESC`,
    [codebaseId]
  );
  return result.rows.map(normalizeEnvironmentRow);
}

/**
 * Find the newest environment record for an exact project checkout path.
 *
 * Unlike operational environment lists, adoption needs the destroyed row: its
 * branch name is the durable route back to an estate after cleanup removed the
 * worktree. Scope by codebase, path, and the cutoff timestamp so neither an
 * unrelated project nor a later checkout that reused the path can cross the
 * ownership boundary.
 */
export async function findLatestByCodebaseAndWorkingPath(
  codebaseId: string,
  workingPath: string,
  createdBefore: Date
): Promise<IsolationEnvironmentRow | null> {
  // SQLite stores datetime('now') as TEXT in this exact shape, so its cutoff
  // must use the same representation for lexicographic comparison. Postgres
  // compares native timestamps and accepts ISO 8601 directly.
  const cutoff =
    getDatabaseType() === 'sqlite'
      ? createdBefore.toISOString().replace('T', ' ').slice(0, 19)
      : createdBefore.toISOString();
  const result = await pool.query<IsolationEnvironmentRow>(
    `SELECT * FROM remote_agent_isolation_environments
     WHERE codebase_id = $1 AND working_path = $2 AND created_at <= $3
     ORDER BY created_at DESC
     LIMIT 1`,
    [codebaseId, workingPath, cutoff]
  );
  const row = result.rows[0];
  return row ? normalizeEnvironmentRow(row) : null;
}

/**
 * Create or update an active isolation environment (upsert).
 * If an active environment with the same (codebase_id, workflow_type, workflow_id) exists,
 * it updates the existing row instead of inserting a duplicate.
 * Refuses with WorktreeRemovalInProgressError while another live process is removing
 * that registration.
 */
export async function create(env: CreateEnvironmentParams): Promise<IsolationEnvironmentRow> {
  const dialect = getDialect();
  const provider = env.provider ?? 'worktree';
  const metadata = { ...env.metadata };
  if (provider === 'worktree') metadata[WORKTREE_REGISTRATION_ID] = crypto.randomUUID();
  // Note: created_by_user_id is intentionally NOT in the DO UPDATE SET — on
  // re-creation (upsert) we preserve the original creator's attribution.
  // The first user to spin up an environment owns it; subsequent reactivations
  // by different users don't transfer ownership. Mirrors created_by_platform.
  const upsert = async (): Promise<IsolationEnvironmentRow | undefined> => {
    const result = await pool.query<IsolationEnvironmentRow>(
      `INSERT INTO remote_agent_isolation_environments
     (codebase_id, workflow_type, workflow_id, provider, working_path, branch_name, created_by_platform, created_by_user_id, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (codebase_id, workflow_type, workflow_id) WHERE status = 'active'
     DO UPDATE SET
       working_path = EXCLUDED.working_path,
       branch_name = EXCLUDED.branch_name,
       provider = EXCLUDED.provider,
       created_by_platform = EXCLUDED.created_by_platform,
       metadata = EXCLUDED.metadata,
       status = 'active',
       created_at = ${dialect.now()}
     WHERE ${unclaimedRemoval('remote_agent_isolation_environments.metadata')}
     RETURNING *`,
      [
        env.codebase_id,
        env.workflow_type,
        env.workflow_id,
        provider,
        env.working_path,
        env.branch_name,
        env.created_by_platform ?? null,
        env.created_by_user_id ?? null,
        JSON.stringify(metadata),
      ]
    );
    return result.rows[0];
  };
  const row = await retryPastRemovalClaim(
    () => findActiveByWorkflow(env.codebase_id, env.workflow_type, env.workflow_id),
    upsert
  );

  if (!row) {
    throw new Error('Failed to create isolation environment: INSERT succeeded but no row returned');
  }

  getLog().debug(
    { envId: row.id, codebaseId: env.codebase_id, branch: env.branch_name },
    'db.isolation_env_create_completed'
  );
  return normalizeEnvironmentRow(row);
}

/**
 * Update environment status
 */
export async function updateStatus(
  id: string,
  status: IsolationEnvironmentRow['status'],
  observed?: IsolationEnvironmentRow
): Promise<void> {
  const predicate = observed ? observedRegistrationPredicate(observed, 3) : undefined;
  const result = await pool.query(
    `UPDATE remote_agent_isolation_environments SET status = $1 WHERE id = $2${
      predicate
        ? ` AND status = 'destroyed'${predicate.sql}
      AND NOT EXISTS (
        SELECT 1 FROM remote_agent_isolation_environments replacement
        WHERE replacement.codebase_id = $${3 + predicate.params.length}
          AND replacement.workflow_type = $${4 + predicate.params.length}
          AND replacement.workflow_id = $${5 + predicate.params.length}
          AND replacement.status = 'active'
      )`
        : ''
    }`,
    [
      status,
      id,
      ...(predicate && observed
        ? [...predicate.params, observed.codebase_id, observed.workflow_type, observed.workflow_id]
        : []),
    ]
  );
  if (result.rowCount === 0) {
    if (observed) throw new WorktreeRegistrationChangedError(id);
    throw new Error(
      `Failed to update isolation environment status: no environment found with id '${id}'`
    );
  }
  getLog().debug({ envId: id, status }, 'db.isolation_env_status_update_completed');
}

/**
 * SQL that holds only while the row is still the observed worktree registration and no
 * process claims its removal. Placeholders start at `$${first}`. Older writers do not
 * rotate a registration token, so a tokenless observation is fenced with the whole
 * observed snapshot instead. Its metadata is compared as it was stored, not as it reads
 * (`observedMetadataJson`), as parsed JSON with SQL NULL read as JSON null, the rule
 * `sameWorktreeRegistration` uses. An observation that does not carry what was stored never
 * matches.
 */
function observedRegistrationPredicate(
  observed: IsolationEnvironmentRow,
  first: number
): { sql: string; params: unknown[] } {
  const $ = (offset: number): string => `$${String(first + offset)}`;
  const legacy = typeof observed.metadata[WORKTREE_REGISTRATION_ID] !== 'string';
  const observedMetadata = legacy ? observedMetadataJson(observed) : undefined;
  const sqlite = getDatabaseType() === 'sqlite';
  const tokenSql = getDialect().jsonText('metadata', WORKTREE_REGISTRATION_ID);
  const sql = ` AND provider = 'worktree'${
    !legacy && !sqlite
      ? ` AND jsonb_typeof(metadata->'${WORKTREE_REGISTRATION_ID}') = 'string'`
      : ''
  }
       AND ${legacy ? `COALESCE(${tokenSql}, '')` : tokenSql} = ${$(0)}
       AND working_path = ${$(1)}${
         legacy
           ? `
       AND branch_name = ${$(2)}
       AND ${sqlite ? `julianday(created_at) = julianday(${$(3)})` : `date_trunc('milliseconds', created_at) = ${$(3)}::timestamptz`}
       AND ${
         sqlite
           ? `${$(4)} IS NOT NULL AND NOT EXISTS (
         WITH current_metadata AS (
           SELECT fullkey, CASE WHEN type = 'integer' THEN 'real' ELSE type END AS type, atom
           FROM json_tree(COALESCE(metadata, 'null'))
         ), observed_metadata AS (
           SELECT fullkey, CASE WHEN type = 'integer' THEN 'real' ELSE type END AS type, atom
           FROM json_tree(${$(4)})
         )
         SELECT * FROM (SELECT * FROM current_metadata EXCEPT SELECT * FROM observed_metadata)
         UNION ALL
         SELECT * FROM (SELECT * FROM observed_metadata EXCEPT SELECT * FROM current_metadata)
       )`
           : `COALESCE(metadata, 'null'::jsonb) = ${$(4)}::jsonb`
       }
       AND codebase_id = ${$(5)} AND workflow_type = ${$(6)} AND workflow_id = ${$(7)}
       AND created_by_platform IS NOT DISTINCT FROM ${$(8)} AND created_by_user_id IS NOT DISTINCT FROM ${$(9)}`
           : ''
       }
       AND ${unclaimedRemoval('metadata')}`;
  const params: unknown[] = [
    observed.metadata[WORKTREE_REGISTRATION_ID] ?? '',
    observed.working_path,
  ];
  if (legacy) {
    params.push(
      observed.branch_name,
      observed.created_at.toISOString(),
      observedMetadata ?? null,
      observed.codebase_id,
      observed.workflow_type,
      observed.workflow_id,
      observed.created_by_platform,
      observed.created_by_user_id
    );
  }
  return { sql, params };
}

function unclaimedRemoval(metadataColumn: string): string {
  return `${getDialect().jsonText(metadataColumn, WORKTREE_REMOVAL_OWNER)} IS NULL`;
}

/**
 * Run a write that a removal claim refuses; `undefined` means refused. When it is
 * refused and the row holds a claim whose owner is provably gone, release that claim
 * and retry once. A claim held by a live owner, or by an owner on another host, is never
 * released: it refuses with WorktreeRemovalInProgressError.
 */
async function retryPastRemovalClaim<T>(
  read: () => Promise<IsolationEnvironmentRow | null>,
  write: () => Promise<T | undefined>
): Promise<T | undefined> {
  const written = await write();
  if (written !== undefined) return written;
  const row = await read();
  const record = row?.metadata[WORKTREE_REMOVAL_OWNER];
  if (row && record !== undefined) {
    const owner = parseProcessOwner(record, `isolation environment ${row.id}`);
    if (!isOwnerProvablyGone(owner)) throw new WorktreeRemovalInProgressError(row.id, owner);
    await pool.query(
      `UPDATE remote_agent_isolation_environments
       SET metadata = ${getDialect().jsonRemove('metadata', WORKTREE_REMOVAL_OWNER)}
       WHERE id = $1 AND ${getDialect().jsonText('metadata', `${WORKTREE_REMOVAL_OWNER}.instance`)} = $2`,
      [row.id, owner.instance]
    );
    getLog().warn({ envId: row.id, owner }, 'db.isolation_env_removal_claim_released');
  }
  // Also covers a claim that was settled between the refused write and the read.
  return write();
}

/** Mark only the observed worktree registration destroyed, never a replacement registration. */
export async function markWorktreeDestroyed(observed: IsolationEnvironmentRow): Promise<void> {
  const predicate = observedRegistrationPredicate(observed, 2);
  const retired = await retryPastRemovalClaim(
    () => getById(observed.id),
    async () => {
      const result = await pool.query(
        `UPDATE remote_agent_isolation_environments SET status = 'destroyed'
         WHERE id = $1${predicate.sql}`,
        [observed.id, ...predicate.params]
      );
      return result.rowCount === 1 ? result : undefined;
    }
  );
  if (!retired) throw new WorktreeRegistrationChangedError(observed.id);
  getLog().debug({ envId: observed.id }, 'db.isolation_env_worktree_destroyed');
}

/**
 * Claim the observed registration with a committed metadata record naming this process,
 * run `remove` with no transaction open, then retire the registration if `remove`
 * resolved after calling `markDestroyed`, or release the claim otherwise. While the claim
 * is held, replacement upserts, adoption, other retirement and run activation in that
 * checkout refuse. A claim whose process died is released by the next writer that meets it.
 */
export async function withWorktreeRegistration<T>(
  observed: IsolationEnvironmentRow,
  remove: (markDestroyed: () => Promise<void>) => Promise<T>
): Promise<T> {
  await claimRemoval(observed);
  let retire = false;
  let result: T;
  try {
    result = await remove(async () => {
      retire = true;
    });
  } catch (error) {
    await settleRemovalClaim(observed.id, false).catch((err: unknown) => {
      getLog().error({ envId: observed.id, err }, 'db.isolation_env_removal_claim_release_failed');
    });
    throw error;
  }
  await settleRemovalClaim(observed.id, retire);
  return result;
}

async function claimRemoval(observed: IsolationEnvironmentRow): Promise<void> {
  const predicate = observedRegistrationPredicate(observed, 3);
  const claimed = await retryPastRemovalClaim(
    () => getById(observed.id),
    async () => {
      const result = await pool.query(
        `UPDATE remote_agent_isolation_environments
         SET metadata = ${claimMetadataSql(2)}
         WHERE id = $1 AND status = 'active'${predicate.sql}`,
        [
          observed.id,
          JSON.stringify({ [WORKTREE_REMOVAL_OWNER]: currentProcessOwner }),
          ...predicate.params,
        ]
      );
      return result.rowCount === 1 ? result : undefined;
    }
  );
  if (!claimed) throw new WorktreeRegistrationChangedError(observed.id);
}

/**
 * The removal claim's metadata write. Stored metadata that is not an object reads as {},
 * so the claim replaces it with the owner instead of merging: PostgreSQL's `||` would make
 * an array with no top-level owner, which the settle step and other writers cannot see.
 * This is the one exception to "stored metadata is not rewritten": reads never write, but
 * this claim may replace a non-object value, and a removal that fails then leaves {}. Every
 * reader already reads that value as {}, so nothing a reader sees is lost.
 */
function claimMetadataSql(param: number): string {
  const sqlite = getDatabaseType() === 'sqlite';
  const isObject = sqlite ? "json_type(metadata) = 'object'" : "jsonb_typeof(metadata) = 'object'";
  return `CASE WHEN ${isObject} THEN ${getDialect().jsonMerge('metadata', param)} ELSE $${String(param)}${sqlite ? '' : '::jsonb'} END`;
}

/** Drop this process's claim, retiring the registration in the same write when asked. */
async function settleRemovalClaim(id: string, retire: boolean): Promise<void> {
  const dialect = getDialect();
  const result = await pool.query(
    `UPDATE remote_agent_isolation_environments
     SET metadata = ${dialect.jsonRemove('metadata', WORKTREE_REMOVAL_OWNER)}${
       retire ? ", status = 'destroyed'" : ''
     }
     WHERE id = $1 AND status = 'active'
       AND ${dialect.jsonText('metadata', `${WORKTREE_REMOVAL_OWNER}.instance`)} = $2`,
    [id, currentProcessOwner.instance]
  );
  if (result.rowCount !== 1) throw new WorktreeRegistrationChangedError(id);
  if (retire) getLog().debug({ envId: id }, 'db.isolation_env_worktree_destroyed');
}

/**
 * Update environment metadata (merge with existing)
 */
export async function updateMetadata(
  id: string,
  metadata: Record<string, unknown>,
  observed?: IsolationEnvironmentRow
): Promise<void> {
  const predicate = observed ? observedRegistrationPredicate(observed, 3) : undefined;
  const write = async () => {
    const result = await pool.query(
      `UPDATE remote_agent_isolation_environments
       SET metadata = ${getDialect().jsonMerge('metadata', 1)}
       WHERE id = $2${predicate ? ` AND status = 'active'${predicate.sql}` : ''}`,
      [JSON.stringify(metadata), id, ...(predicate?.params ?? [])]
    );
    return result.rowCount === 0 ? undefined : result;
  };

  if (!(observed ? await retryPastRemovalClaim(() => getById(id), write) : await write())) {
    if (observed) throw new Error(`Worktree ${id} changed during adoption; inspect it and retry`);
    throw new Error(
      `Failed to update isolation environment metadata: no environment found with id '${id}'`
    );
  }
}

/**
 * Count active environments for a codebase (for limit checks)
 */
export async function countActiveByCodebase(codebaseId: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*) as count FROM remote_agent_isolation_environments
     WHERE codebase_id = $1 AND status = 'active'`,
    [codebaseId]
  );
  return parseInt(result.rows[0]?.count ?? '0', 10);
}

/** Whether a claiming run's lock is one a cleanup sweep can release. */
export function isSettleableRunStatus(status: string): boolean {
  return (SETTLEABLE_WORKFLOW_STATUSES as readonly string[]).includes(status);
}

/**
 * Find a workflow run that still owns an environment, the signal that pins an env
 * for cleanup; see liveRunOwnerSql for what owning means. `excludeRunId` leaves out
 * a run that is still claimable while it decides about its own environment.
 * Cleanup reads it together with waiting hand-offs through getEnvUse instead.
 */
export async function getLiveRunOwningEnv(
  envId: string,
  release?: FailedRunRelease,
  excludeRunId?: string
): Promise<{ id: string; status: WorkflowRunStatus } | null> {
  const params: unknown[] = [envId];
  const result = await pool.query<{ id: string; status: string }>(
    liveRunOwnerSql(params, release, excludeRunId),
    params
  );
  const row = result.rows[0];
  return row ? { id: row.id, status: readWorkflowRunStatus(row.id, row.status) } : null;
}

/**
 * Find stale environments (no activity for specified days)
 */
export async function findStaleEnvironments(
  staleDays = 14
): Promise<readonly EnvironmentWithCodebasePath[]> {
  const dialect = getDialect();
  // Both conditions use the same staleDays value but need separate placeholders
  const staleActivityThreshold = dialect.nowMinusDays(1);
  const staleCreationThreshold = dialect.nowMinusDays(2);

  const ageBasedIds = getRegisteredPlatformPolicies()
    .filter(policy => policy.workspaceRetention === 'age-based')
    .map(policy => policy.id);
  const retentionFilter = ageBasedIds.length
    ? `AND e.created_by_platform IN (${ageBasedIds.map((_, index) => `$${index + 3}`).join(', ')})`
    : 'AND 1 = 0';

  const result = await pool.query<EnvironmentWithCodebasePath>(
    `SELECT e.*, c.default_cwd as codebase_default_cwd, c.name as codebase_name
     FROM remote_agent_isolation_environments e
     JOIN remote_agent_codebases c ON e.codebase_id = c.id
     WHERE e.status = 'active'
       AND e.created_by_platform IS NOT NULL
       ${retentionFilter}
       AND NOT EXISTS (
         SELECT 1 FROM remote_agent_conversations conv
         WHERE conv.isolation_env_id = e.id
           AND conv.last_activity_at > ${staleActivityThreshold}
       )
       AND e.created_at < ${staleCreationThreshold}`,
    [staleDays, staleDays, ...ageBasedIds]
  );
  return result.rows.map(normalizeEnvironmentWithCodebase);
}

/**
 * Find an active isolation environment by branch name.
 * Returns the environment row joined with its codebase's default_cwd,
 * or null if no active environment matches.
 */
export async function findActiveByBranchName(
  branchName: string
): Promise<EnvironmentWithCodebasePath | null> {
  const result = await pool.query<EnvironmentWithCodebasePath>(
    `SELECT e.*, c.default_cwd as codebase_default_cwd, c.name as codebase_name
     FROM remote_agent_isolation_environments e
     JOIN remote_agent_codebases c ON e.codebase_id = c.id
     WHERE e.branch_name = $1 AND e.status = 'active'
     ORDER BY e.created_at DESC
     LIMIT 1`,
    [branchName]
  );
  const row = result.rows[0];
  return row ? normalizeEnvironmentWithCodebase(row) : null;
}

/**
 * List all active environments with their codebase info (for cleanup)
 */
export async function listAllActiveWithCodebase(): Promise<readonly EnvironmentWithCodebase[]> {
  const result = await pool.query<EnvironmentWithCodebase>(
    `SELECT e.*, c.default_cwd as codebase_default_cwd, c.name as codebase_name, c.repository_url as codebase_repository_url
     FROM remote_agent_isolation_environments e
     JOIN remote_agent_codebases c ON e.codebase_id = c.id
     WHERE e.status = 'active'
     ORDER BY e.created_at DESC`
  );
  return result.rows.map(normalizeEnvironmentWithCodebase);
}

/**
 * List active environments for a codebase with days since last activity
 * Used for worktree breakdown and limit messaging
 */
export async function listByCodebaseWithAge(
  codebaseId: string
): Promise<readonly (IsolationEnvironmentRow & { days_since_activity: number })[]> {
  const dialect = getDialect();
  const daysSinceCreated = dialect.daysSince('e.created_at');
  const daysSinceActivity = dialect.daysSince('MAX(conv.last_activity_at)');

  const result = await pool.query<IsolationEnvironmentRow & { days_since_activity: number }>(
    `SELECT e.*,
            COALESCE(
              (SELECT ${daysSinceActivity}
               FROM remote_agent_conversations conv
               WHERE conv.isolation_env_id = e.id),
              ${daysSinceCreated}
            ) as days_since_activity
     FROM remote_agent_isolation_environments e
     WHERE e.codebase_id = $1 AND e.status = 'active'
     ORDER BY e.created_at DESC`,
    [codebaseId]
  );
  return result.rows.map(normalizeEnvironmentRow);
}

/**
 * List active CONTAINER isolation environments (folder-project container backend),
 * newest first, with the codebase name and age in days. This inventory serves
 * both listing and cleanup. Listing's environment-ID run match is display-only;
 * cleanup separately checks wider ownership via {@link getLiveRunOwningEnv}.
 */
export async function listActiveContainerEnvironments(): Promise<
  readonly (IsolationEnvironmentRow & {
    codebase_name: string;
    days_since_created: number;
  })[]
> {
  const dialect = getDialect();
  const result = await pool.query<
    IsolationEnvironmentRow & { codebase_name: string; days_since_created: number }
  >(
    `SELECT e.*, c.name as codebase_name, ${dialect.daysSince('e.created_at')} as days_since_created
     FROM remote_agent_isolation_environments e
     JOIN remote_agent_codebases c ON e.codebase_id = c.id
     WHERE ${ACTIVE_CONTAINER_ENVIRONMENT_PREDICATE}
     ORDER BY e.created_at DESC`
  );
  return result.rows.map(normalizeEnvironmentRow);
}

/**
 * Create an IIsolationStore adapter from the DB query functions.
 * Used by IsolationResolver for dependency injection.
 */
export function createIsolationStore(): IIsolationStore {
  return {
    getById,
    findActiveByWorkflow,
    listActive,
    create: (env: CreateEnvironmentParams) => create(env),
    updateStatus,
    updateMetadata,
    markWorktreeDestroyed,
    withWorktreeRegistration,
    countActiveByCodebase,
  };
}
