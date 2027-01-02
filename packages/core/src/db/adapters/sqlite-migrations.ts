/**
 * Additive upgrades for SQLite databases created before newer schema additions.
 * SQLite's CREATE TABLE IF NOT EXISTS skips entirely for existing tables, so new
 * columns must be added via ALTER TABLE for databases created before the columns
 * were added to createSchema().
 */
import { tellOperator } from '@archon/paths/operator-warning';
import type { Database } from 'bun:sqlite';
import { createLogger } from '@archon/paths';
import { LEGACY_VENDOR_ALIASES } from '@archon/providers/credential-catalog';
import { ADOPT_USER_PROVIDER_KEYS_SQL, PENDING_ADOPTION_SQL } from '../credential-adoption';
import { addOpenFailureIndexes } from './open-failures-index';
import { addSettledEnds } from './settled-ends-columns';
import { addAttentionSequence, hasPendingAttentionTriggers } from './attention-sequence-sql';
import { isSqliteBusy } from './sqlite-busy';
import { prepareAll, prepareGet } from './sqlite-statements';

/**
 * One upgrade step. A `tolerated` step logs its failure and lets the database open,
 * so one bad table cannot abort schema init. A `required` step's failure aborts the
 * open.
 */
type Migration = {
  apply: (db: Database, resourceSlotHoldersTable: (name: string) => string) => void;
} & ({ kind: 'tolerated'; failureEvent: string } | { kind: 'required' }) &
  ({ scope: 'schema' } | { scope: 'data'; pending: (db: Database) => boolean });

function columnNames(db: Database, table: string): Set<string> {
  return new Set(
    prepareAll<{ name: string }>(db, `PRAGMA table_info('${table}')`).map(c => c.name)
  );
}

/**
 * Apply every migration in order. False when a tolerated step failed: a database
 * missing a failed migration must NOT be stamped as fully applied by this build, or
 * the vintage becomes a wrong answer that gets believed.
 *
 * `resourceSlotHoldersTable` is the holders table definition createSchema() also
 * uses; it stays in sqlite.ts, where the vintage extractor resolves createSchema()'s
 * interpolations.
 */
export function migrateColumns(
  db: Database,
  resourceSlotHoldersTable: (name: string) => string
): boolean {
  let allApplied = true;
  for (const migration of sqliteMigrations) {
    if (migration.kind === 'required') {
      migration.apply(db, resourceSlotHoldersTable);
      continue;
    }
    try {
      migration.apply(db, resourceSlotHoldersTable);
    } catch (e: unknown) {
      if (isSqliteBusy(e)) throw e;
      createLogger('db.sqlite').warn({ err: e as Error }, migration.failureEvent);
      tellOperator(`The database could not be brought up to date in full: ${(e as Error).message}`);
      allApplied = false;
    }
  }
  return allApplied;
}

/** The migrations, in the order they run. */
const sqliteMigrations: readonly Migration[] = [
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_schema_fingerprint_failed',
    apply: db => {
      if (!columnNames(db, 'remote_agent_schema_version').has('schema_fingerprint')) {
        db.run('ALTER TABLE remote_agent_schema_version ADD COLUMN schema_fingerprint TEXT');
      }
    },
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_users_columns_failed',
    apply: addUserRole,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_codebases_columns_failed',
    apply: addCodebaseColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_conversations_columns_failed',
    apply: addConversationColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_workflow_runs_columns_failed',
    apply: addWorkflowRunColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_session_columns_failed',
    apply: addSessionColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_messages_columns_failed',
    apply: addMessageColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_isolation_environments_columns_failed',
    apply: addIsolationEnvironmentColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_user_ai_prefs_columns_failed',
    apply: addUserAiPrefsColumns,
  },
  {
    kind: 'required',
    scope: 'data',
    apply: addWorkflowEventOrder,
    pending: hasPendingEventSequence,
  },
  {
    kind: 'tolerated',
    scope: 'data',
    pending: hasLegacyProviderKeys,
    failureEvent: 'db.sqlite_migration_provider_key_vendor_ids_failed',
    apply: renameProviderKeysToVendorIds,
  },
  {
    kind: 'tolerated',
    scope: 'data',
    pending: hasUnadoptedProviderKeys,
    failureEvent: 'db.sqlite_migration_credential_adoption_failed',
    apply: adoptUserProviderKeys,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_resource_slot_holders_failed',
    apply: widenResourceSlotHolders,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_receipt_bindings_columns_failed',
    apply: addReceiptBindingColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_columns_failed',
    apply: addItemColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_open_failures_index_failed',
    apply: addOpenFailureIndexes,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_start_limit_columns_failed',
    apply: addStartLimitColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_start_overrides_column_failed',
    apply: addStartOverridesColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_checkout_pr_column_failed',
    apply: addCheckoutPrColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_completed_outcome_column_failed',
    apply: addCompletedOutcomeColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_state_revisions_columns_failed',
    apply: addStateRevisionColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_node_session_model_column_failed',
    apply: addNodeSessionModelColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_run_node_session_turn_column_failed',
    apply: addRunNodeSessionTurnColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_wait_subject_columns_failed',
    apply: addItemWaitSubjectColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_wait_about_kind_column_failed',
    apply: addItemWaitAboutKindColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_wait_since_commit_column_failed',
    apply: addItemWaitSinceCommitColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_wait_cannot_end_reason_column_failed',
    apply: addItemWaitCannotEndReasonColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_change_columns_failed',
    apply: addItemChangeColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_files_retired_at_column_failed',
    apply: addFilesRetiredAtColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_owner_seen_at_column_failed',
    apply: addOwnerSeenAtColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_install_hold_reason_column_failed',
    apply: addInstallHoldReasonColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_web_push_asks_since_column_failed',
    apply: addWebPushAsksSinceColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_retries_receipt_column_failed',
    apply: addRetriesReceiptColumn,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_install_hold_set_id_columns_failed',
    apply: addInstallHoldSetIdColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_item_run_configs_failed',
    apply: addItemRunConfigs,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_answerer_proof_columns_failed',
    apply: addAnswererProofColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_turn_credential_columns_failed',
    apply: addTurnCredentialColumns,
  },
  {
    kind: 'tolerated',
    scope: 'schema',
    failureEvent: 'db.sqlite_migration_fired_source_column_failed',
    apply: addFiredSourceColumn,
  },
  // Required: the attention listing reads the column.
  { kind: 'required', scope: 'schema', apply: addAnswerOwedColumn },
  // Required: every admission reads the column.
  { kind: 'required', scope: 'schema', apply: addAwaitedPullRequestColumn },
  { kind: 'required', scope: 'schema', apply: alignEventArchiveColumns },
  // Required: the tracker, push notices and the attention listing name these indexes.
  { kind: 'required', scope: 'schema', apply: addSettledEnds },
  // Last: its triggers name the columns earlier steps may have added.
  {
    kind: 'required',
    scope: 'data',
    apply: addAttentionSequence,
    pending: hasPendingAttentionTriggers,
  },
];

// Keep 'admin' for older writers and existing rows; new writers insert 'member'.
// Changing a SQLite column default would require a table rebuild.
// Better Auth's own tables are PostgreSQL-only — web auth is never enabled
// on SQLite — so only the role column is backfilled here.
function addUserRole(db: Database): void {
  if (!columnNames(db, 'remote_agent_users').has('role')) {
    db.run("ALTER TABLE remote_agent_users ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'");
  }
}

function addCodebaseColumns(db: Database): void {
  const codebaseColNames = columnNames(db, 'remote_agent_codebases');
  if (!codebaseColNames.has('default_branch')) {
    db.run('ALTER TABLE remote_agent_codebases ADD COLUMN default_branch TEXT');
  }
  if (!codebaseColNames.has('kind')) {
    db.run("ALTER TABLE remote_agent_codebases ADD COLUMN kind TEXT NOT NULL DEFAULT 'repo'");
  }
  // No backfill: NULL means the storage identity is derived from the name and path.
  if (!codebaseColNames.has('storage_key')) {
    db.run('ALTER TABLE remote_agent_codebases ADD COLUMN storage_key TEXT');
  }
}

function addConversationColumns(db: Database): void {
  const colNames = columnNames(db, 'remote_agent_conversations');
  if (!colNames.has('title')) {
    db.run('ALTER TABLE remote_agent_conversations ADD COLUMN title TEXT');
  }
  if (!colNames.has('deleted_at')) {
    db.run('ALTER TABLE remote_agent_conversations ADD COLUMN deleted_at TEXT');
  }
  if (!colNames.has('hidden')) {
    db.run('ALTER TABLE remote_agent_conversations ADD COLUMN hidden INTEGER DEFAULT 0');
  }
  if (!colNames.has('user_id')) {
    db.run(
      'ALTER TABLE remote_agent_conversations ADD COLUMN user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL'
    );
  }
  // Indexes must be created here, not in createSchema(): these columns don't
  // exist on older databases until the ALTER TABLE statements above run, and
  // CREATE INDEX on a missing column aborts the entire createSchema()
  // exec block. Idempotent so they're safe to run unconditionally.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_conversations_user_id ON remote_agent_conversations(user_id) WHERE user_id IS NOT NULL'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_conversations_hidden ON remote_agent_conversations(hidden)'
  );
  // idx_conversations_codebase was originally non-partial. Replace it once,
  // not on every open: an unconditional DROP + CREATE rebuilds the index
  // each time the adapter is constructed, and leaves a window where the
  // index is gone if the re-create fails.
  const existingCodebaseIdx = prepareGet<{ sql: string | null }>(
    db,
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_conversations_codebase'"
  );
  if (existingCodebaseIdx && !(existingCodebaseIdx.sql ?? '').includes('deleted_at IS NULL')) {
    db.run('DROP INDEX idx_conversations_codebase');
  }
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_conversations_codebase ON remote_agent_conversations(codebase_id) WHERE deleted_at IS NULL'
  );
}

function addWorkflowRunColumns(db: Database): void {
  const wfColNames = columnNames(db, 'remote_agent_workflow_runs');
  if (!wfColNames.has('parent_conversation_id')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN parent_conversation_id TEXT');
  }
  if (!wfColNames.has('origin')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN origin TEXT');
  }
  if (!wfColNames.has('working_path')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN working_path TEXT');
  }
  if (!wfColNames.has('user_id')) {
    db.run(
      'ALTER TABLE remote_agent_workflow_runs ADD COLUMN user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL'
    );
  }
  // Run-tree parent (#2121 Phase 2). Self-referential FK — a `workflow:` sub-run
  // links back to its spawning parent. ON DELETE SET NULL so deleting a parent
  // orphans children rather than cascade-deleting their audit trail.
  if (!wfColNames.has('parent_run_id')) {
    db.run(
      'ALTER TABLE remote_agent_workflow_runs ADD COLUMN parent_run_id TEXT REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL'
    );
  }
  // Between-run continuation (#2747). Self-referential FK mirroring
  // parent_run_id — written once at run creation, never on resume.
  if (!wfColNames.has('adopted_from_run_id')) {
    db.run(
      'ALTER TABLE remote_agent_workflow_runs ADD COLUMN adopted_from_run_id TEXT REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL'
    );
  }
  // Durable output root (#2200). The resolved ~/.archon/workspaces/<project>/
  // directory this run's artifacts, logs, and state live under, written once
  // at run start so historical artifacts survive a codebase rename (#1192).
  // `checkout_baseline` (#3305) is the JSON checkout observation written once when the run wins
  // its execution claim. NULL means not recorded.
  for (const column of ['output_root', 'checkout_baseline', 'active_phase_started_at'])
    if (!wfColNames.has(column))
      db.run(`ALTER TABLE remote_agent_workflow_runs ADD COLUMN ${column} TEXT`);
  if (!wfColNames.has('outcome')) {
    db.run(
      "ALTER TABLE remote_agent_workflow_runs ADD COLUMN outcome TEXT CHECK (outcome IN ('succeeded', 'failed'))"
    );
  }
  // Same rationale as idx_conversations_user_id in addConversationColumns.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_user_id ON remote_agent_workflow_runs(user_id) WHERE user_id IS NOT NULL'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_run ON remote_agent_workflow_runs(parent_run_id) WHERE parent_run_id IS NOT NULL'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_adopted_from ON remote_agent_workflow_runs(adopted_from_run_id) WHERE adopted_from_run_id IS NOT NULL'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_conv ON remote_agent_workflow_runs(parent_conversation_id)'
  );
  // The dashboard lists one codebase's runs newest first, all of them or those in some statuses,
  // and counts them by status: this pair turns each listing's scan into a search and lets the
  // counts read one index alone. The second replaces the index on (codebase_id, status).
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_started ON remote_agent_workflow_runs(codebase_id, started_at)'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_status_started ON remote_agent_workflow_runs(codebase_id, status, started_at)'
  );
  db.run('DROP INDEX IF EXISTS idx_workflow_runs_codebase_status');
  // The run list (`listRunsSql`) pages every run, or those in one status, newest start first and
  // then by id, across the whole install. The second replaces the index on (status).
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_started ON remote_agent_workflow_runs(started_at, id)'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_started ON remote_agent_workflow_runs(status, started_at, id)'
  );
  db.run('DROP INDEX IF EXISTS idx_workflow_runs_status');
  // Live runs only, so admission's reads inside its write transaction and the checkout rule's
  // lookup never read terminal history. SQLite uses a partial index only when the query states
  // its predicate as written: it is `liveRunCondition()` in workflow-run-reads.ts.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_live ON remote_agent_workflow_runs(started_at, id) WHERE status IN ('pending', 'running', 'paused')"
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_live_path ON remote_agent_workflow_runs(working_path) WHERE status IN ('pending', 'running', 'paused')"
  );
  // The 5 s wake pass's candidates: paused runs and failed runs with a quota schedule an older
  // binary left untriggered. The predicate is the `candidate` term of
  // `dueWorkflowContinuationsSql`, which names this index with INDEXED BY. The json_valid guard
  // is that term's own text, and it keeps a write of malformed metadata from failing.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_wake ON remote_agent_workflow_runs(status) WHERE (status = 'paused' OR (status = 'failed' AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.scheduled_resume.resumeAt') END IS NOT NULL AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.scheduled_resume.triggeredAt') END IS NULL))"
  );
  // The checkout holder read's lookups (isolation-env-users.ts), one per way a run is attached to
  // a checkout, so it never reads run history. SQLite uses an expression index only when the
  // query spells the expression the same way; the json_valid guard is as for idx_workflow_runs_wake.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_path ON remote_agent_workflow_runs(codebase_id, working_path) WHERE working_path IS NOT NULL'
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_env ON remote_agent_workflow_runs(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.isolation_env_id') END) WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.isolation_env_id') END IS NOT NULL"
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_owned_env ON remote_agent_workflow_runs(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.owned_worktree.envId') END) WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.owned_worktree.envId') END IS NOT NULL"
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_handoff_from ON remote_agent_workflow_runs(CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.checkout_handoff.runId') END) WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.checkout_handoff.runId') END IS NOT NULL"
  );
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_asks_worktree ON remote_agent_workflow_runs(codebase_id, CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.asks_checkout.worktree') END) WHERE CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.asks_checkout.worktree') END IS NOT NULL"
  );
}

function addSessionColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_sessions').has('ended_reason')) {
    db.run('ALTER TABLE remote_agent_sessions ADD COLUMN ended_reason TEXT');
  }
}

function addMessageColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_messages').has('user_id')) {
    db.run(
      'ALTER TABLE remote_agent_messages ADD COLUMN user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL'
    );
  }
}

function addIsolationEnvironmentColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_isolation_environments').has('created_by_user_id')) {
    db.run(
      'ALTER TABLE remote_agent_isolation_environments ADD COLUMN created_by_user_id TEXT REFERENCES remote_agent_users(id) ON DELETE SET NULL'
    );
  }
}

// #1998: default_model is the per-user default CHAT model, written atomically with
// default_provider. The table itself shipped with Phase 3 (#1948), so pre-existing
// installs need this ALTER — CREATE TABLE IF NOT EXISTS in createSchema() is a no-op
// for them.
function addUserAiPrefsColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_user_ai_prefs').has('default_model')) {
    db.run('ALTER TABLE remote_agent_user_ai_prefs ADD COLUMN default_model TEXT');
  }
}

// The high-water row survives event deletion. SQLite serializes writers;
// PostgreSQL records its sequence allocation here in the deferred trigger.
function addWorkflowEventOrder(db: Database): void {
  db.transaction(() => {
    if (!columnNames(db, 'remote_agent_workflow_events').has('event_order')) {
      db.run('ALTER TABLE remote_agent_workflow_events ADD COLUMN event_order INTEGER');
    }
    db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_events_run_order
         ON remote_agent_workflow_events(workflow_run_id, event_order)
         WHERE event_order IS NOT NULL`
    );
    db.run(`CREATE TABLE IF NOT EXISTS remote_agent_workflow_event_sequence (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      value INTEGER NOT NULL DEFAULT 0
    )`);
    db.run(`INSERT INTO remote_agent_workflow_event_sequence (id, value)
      SELECT 1, COALESCE(MAX(event_order), 0) FROM remote_agent_workflow_events WHERE true
      ON CONFLICT(id) DO UPDATE SET value = MAX(value, excluded.value)`);
    db.run(`CREATE TABLE IF NOT EXISTS remote_agent_workflow_event_archive AS
          SELECT * FROM remote_agent_workflow_events WHERE false`);
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_event_archive_order
          ON remote_agent_workflow_event_archive(event_order)`);
    db.run(`CREATE TRIGGER IF NOT EXISTS remote_agent_workflow_events_archive
          BEFORE DELETE ON remote_agent_workflow_events
          BEGIN
            INSERT INTO remote_agent_workflow_event_archive
              SELECT * FROM remote_agent_workflow_events WHERE rowid = OLD.rowid;
          END`);
    db.run('DROP TRIGGER IF EXISTS remote_agent_workflow_events_assign_order');
    db.run(
      `CREATE TRIGGER remote_agent_workflow_events_assign_order
         AFTER INSERT ON remote_agent_workflow_events
         BEGIN
           UPDATE remote_agent_workflow_event_sequence SET value = value + 1 WHERE id = 1;
           UPDATE remote_agent_workflow_events
           SET event_order = (SELECT value FROM remote_agent_workflow_event_sequence WHERE id = 1)
           WHERE rowid = NEW.rowid;
         END`
    );
    db.run(`CREATE INDEX IF NOT EXISTS idx_workflow_events_order
      ON remote_agent_workflow_events(event_order)`);
  }).immediate();
}

/** The step of every migration, in order, for the startup fingerprint. */
export function sqliteMigrationSteps(): readonly Migration['apply'][] {
  return sqliteMigrations.map(migration => migration.apply);
}

export function hasPendingSqliteDataRepairs(db: Database): boolean {
  return sqliteMigrations.some(migration => migration.scope === 'data' && migration.pending(db));
}

function hasLegacyProviderKeys(db: Database): boolean {
  const legacyProviders = Object.keys(LEGACY_VENDOR_ALIASES);
  return !!prepareGet(
    db,
    `SELECT 1 FROM remote_agent_user_provider_keys WHERE provider IN (${legacyProviders.map(() => '?').join(',')}) LIMIT 1`,
    legacyProviders
  );
}

function hasPendingEventSequence(db: Database): boolean {
  return !prepareGet(
    db,
    `SELECT 1 FROM remote_agent_workflow_event_sequence
    WHERE id = 1 AND value >= (SELECT COALESCE(MAX(event_order), 0) FROM remote_agent_workflow_events)`
  );
}

function hasUnadoptedProviderKeys(db: Database): boolean {
  return !!prepareGet(db, `${PENDING_ADOPTION_SQL} LIMIT 1`);
}

/** Adopt per-user credentials as named ones, once each (see `../credential-adoption`). */
function adoptUserProviderKeys(db: Database): void {
  db.transaction(() => db.exec(ADOPT_USER_PROVIDER_KEYS_SQL))();
}

// Vendor rows win conflicts with legacy rows. The SQL counterpart is checked
// against the provider catalog in sqlite-migrations.test.ts.
function renameProviderKeysToVendorIds(db: Database): void {
  db.transaction(() => {
    for (const [legacy, vendor] of Object.entries(LEGACY_VENDOR_ALIASES)) {
      db.run(
        `DELETE FROM remote_agent_user_provider_keys
        WHERE provider = ? AND EXISTS (
          SELECT 1 FROM remote_agent_user_provider_keys v
          WHERE v.user_id = remote_agent_user_provider_keys.user_id AND v.provider = ?
        )`,
        [legacy, vendor]
      );
      db.run('UPDATE remote_agent_user_provider_keys SET provider = ? WHERE provider = ?', [
        vendor,
        legacy,
      ]);
    }
  })();
}

// Resource slot holders gained the 'attempt' kind and its owner columns (#2816).
// SQLite cannot alter a CHECK, so a table created with the narrow ('run') CHECK is
// rebuilt once. Only unreleased dev builds created that shape. BEGIN IMMEDIATE and
// the re-check make a concurrent opener skip instead of rebuilding twice.
function widenResourceSlotHolders(
  db: Database,
  resourceSlotHoldersTable: (name: string) => string
): void {
  const holdersSql = (): string =>
    prepareGet<{ sql: string }>(
      db,
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'remote_agent_resource_slot_holders'"
    )?.sql ?? '';
  if (holdersSql().includes("'attempt'")) return;
  db.transaction(() => {
    if (!holdersSql().includes("'attempt'")) {
      db.run(resourceSlotHoldersTable('remote_agent_resource_slot_holders_next'));
      db.run(
        `INSERT INTO remote_agent_resource_slot_holders_next
                 (resource_key, holder_kind, holder_id, acquired_at)
               SELECT resource_key, holder_kind, holder_id, acquired_at
                 FROM remote_agent_resource_slot_holders`
      );
      db.run('DROP TABLE remote_agent_resource_slot_holders');
      db.run(
        'ALTER TABLE remote_agent_resource_slot_holders_next RENAME TO remote_agent_resource_slot_holders'
      );
    }
  }).immediate();
}

// Names of event-derived inputs, a checkout hand-off and a binding's own item key live
// beside the binding intent, not in it: older binaries parse `intent` strictly and would
// refuse an extra key. A forge refusal lives beside `preparation_error`, whose stored
// values keep their meaning.
function addReceiptBindingColumns(db: Database): void {
  const columns = columnNames(db, 'remote_agent_start_receipt_bindings');
  for (const column of [
    'event_input_names',
    'checkout_from',
    'item_key',
    'forge_refusal',
    'preparation_process',
    'refusal',
    'withdrawn_at',
    'withdrawn_via',
    'withdrawn_by_declared',
    'withdrawn_by_user_id',
    'withdrawn_by_proof',
    'withdrawn_from_run_id',
    'withdrawn_from_node_path',
    'replaced_at',
    'replaced_by',
    'start_id',
    'codebase_id',
    'preparation_retry_at',
  ])
    if (!columns.has(column))
      db.run(`ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN ${column} TEXT`);
  // How many preparations failed, and what the refusal's write saw; see migrations/000_combined.sql.
  for (const column of ['preparation_attempts', 'runs_seen_recorded', 'item_ends_seen'])
    if (!columns.has(column))
      db.run(`ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN ${column} INTEGER`);
  // The starts withdrawn unprepared or refused; see migrations/000_combined.sql.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_start_binding_withdrawn ON remote_agent_start_receipt_bindings(withdrawn_at) WHERE withdrawn_at IS NOT NULL'
  );
  // The start an id names; see migrations/000_combined.sql.
  db.run(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_start_binding_start_id ON remote_agent_start_receipt_bindings(start_id) WHERE start_id IS NOT NULL'
  );
  // The start ledger's three reads — the bindings being prepared, the held starts and the
  // refusals — belong to the hold commands and the item readers, and each asks for one preparation
  // status (or `pending` and `failed`) and names no host, so `idx_start_binding_preparation`, which
  // leads with host_id, cannot serve any of them. The ordering column follows the status and the
  // binding id closes it, so `preparing` and `rejected` — the two single-status reads, both ordered
  // by `updated_at, binding_id` — neither scan nor sort. The held starts ask for two statuses and
  // order by `created_at, binding_id`, so their rows are sorted however they are indexed: one
  // index serves them too. See migrations/000_combined.sql.
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_start_binding_status_updated
       ON remote_agent_start_receipt_bindings(preparation_status, updated_at, binding_id)`
  );
  // The starts that name one item by the binding's own key; see migrations/000_combined.sql.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_start_binding_item_key ON remote_agent_start_receipt_bindings(item_key) WHERE item_key IS NOT NULL'
  );
  // The starts handed one run's checkout: the holder read's lookup, as for idx_workflow_runs_env.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_start_binding_checkout_from ON remote_agent_start_receipt_bindings(CASE WHEN json_valid(checkout_from) THEN json_extract(checkout_from, '$.runId') END) WHERE CASE WHEN json_valid(checkout_from) THEN json_extract(checkout_from, '$.runId') END IS NOT NULL"
  );
}

// A binding's start limit and the limit it grants, beside the intent for the same reason,
// and what each start request counted under or granted; see migrations/000_combined.sql.
function addStartLimitColumns(db: Database): void {
  const bindings = columnNames(db, 'remote_agent_start_receipt_bindings');
  for (const column of ['start_limit', 'grants_limit'])
    if (!bindings.has(column))
      db.run(`ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN ${column} TEXT`);
  const requests = columnNames(db, 'remote_agent_resource_start_requests');
  for (const column of ['start_limit', 'grants_limit'])
    if (!requests.has(column))
      db.run(`ALTER TABLE remote_agent_resource_start_requests ADD COLUMN ${column} TEXT`);
}

// A fire's `--config` and `--model` for its starts, beside the intent for the same reason:
// an older binary parses `intent` strictly and would refuse a key it does not know.
function addStartOverridesColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_start_receipt_bindings').has('start_overrides'))
    db.run('ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN start_overrides TEXT');
}

// The pull request a `checkout: pr-head` binding starts on, beside the intent for the same
// reason as `start_overrides`.
function addCheckoutPrColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_start_receipt_bindings').has('checkout_pr'))
    db.run('ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN checkout_pr TEXT');
}

// A receipt records the key a start named; its start request and the run point at the item.
function addItemColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_items').has('title')) {
    db.run('ALTER TABLE remote_agent_items ADD COLUMN title TEXT');
  }
  if (!columnNames(db, 'remote_agent_start_receipts').has('item_key')) {
    db.run('ALTER TABLE remote_agent_start_receipts ADD COLUMN item_key TEXT');
  }
  // The starts that name one item by their receipt's key; see migrations/000_combined.sql.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_start_receipts_item_key ON remote_agent_start_receipts(item_key) WHERE item_key IS NOT NULL'
  );
  if (!columnNames(db, 'remote_agent_resource_start_requests').has('item_id')) {
    db.run(
      'ALTER TABLE remote_agent_resource_start_requests ADD COLUMN item_id TEXT REFERENCES remote_agent_items(id)'
    );
  }
  if (!columnNames(db, 'remote_agent_workflow_runs').has('item_id')) {
    db.run(
      'ALTER TABLE remote_agent_workflow_runs ADD COLUMN item_id TEXT REFERENCES remote_agent_items(id)'
    );
  }
  // The run order's tie-break on SQLite is the rowid; see migrations/000_combined.sql.
  if (!columnNames(db, 'remote_agent_items').has('moved_on_at')) {
    db.run('ALTER TABLE remote_agent_items ADD COLUMN moved_on_at TEXT');
  }
  if (!columnNames(db, 'remote_agent_items').has('moved_on_tie')) {
    db.run('ALTER TABLE remote_agent_items ADD COLUMN moved_on_tie INTEGER');
  }
  // An item's runs, in start order. `(item_id)` alone left the stopped-item read visiting every
  // run of the item to answer "is a later step run still owed", parsing each one's metadata; the
  // start time is the key it compares, so the same seek answers from the index. It replaces the
  // single-column index rather than joining it, so the table keeps one.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_workflow_runs_item_started ON remote_agent_workflow_runs(item_id, started_at) WHERE item_id IS NOT NULL'
  );
  db.run('DROP INDEX IF EXISTS idx_workflow_runs_item');
  // An item's steps, in start order: the seek for the step an item stands at (`standingStep`).
  // Observing runs are left out, so an item a workflow keeps observing
  // costs that seek nothing; the predicate is `stepRun` as that read states it. Its
  // json_valid guard keeps a row of malformed metadata from failing this migration and later
  // writes, as for idx_workflow_runs_wake.
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_workflow_runs_item_steps ON remote_agent_workflow_runs(item_id, started_at) WHERE item_id IS NOT NULL AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.observes_item') END IS NULL"
  );
  // An item's active links from the other side; `idx_item_links_active` leads with the from side.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_item_links_active_to ON remote_agent_item_links(to_item_id) WHERE ended_at IS NULL'
  );
  // The item read finds an item's starts by status and a receipt binding's start.
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_resource_start_item ON remote_agent_resource_start_requests(item_id, status)'
  );
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_resource_start_receipt ON remote_agent_resource_start_requests(receipt_id, binding_id)'
  );
}

// The run config an item carries; see migrations/000_combined.sql. Created here and not in
// createSchema(), so this step knows the table is new and copies each item's config from its
// latest run once, as the Postgres schema does. A later open finds the table and copies
// nothing, so nothing changes an item's config by itself.
function addItemRunConfigs(db: Database): void {
  if (
    prepareGet(
      db,
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_agent_item_run_configs'"
    )
  )
    return;
  db.run(`CREATE TABLE remote_agent_item_run_configs (
    item_id TEXT PRIMARY KEY REFERENCES remote_agent_items(id),
    run_config TEXT NOT NULL,
    by_declared TEXT,
    by_user_id TEXT,
    by_proof TEXT,
    via TEXT NOT NULL,
    from_run_id TEXT,
    from_node_path TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  // The latest run in the item's run order (start, then rowid), and only when its metadata
  // reads and names a run config.
  db.run(`INSERT INTO remote_agent_item_run_configs (item_id, run_config, via, created_at)
    SELECT item_id, metadata -> '$.run_config', 'upgrade', started_at
      FROM (SELECT r.item_id, r.metadata, r.started_at,
                   ROW_NUMBER() OVER (PARTITION BY r.item_id ORDER BY r.started_at DESC, r.rowid DESC) AS n
              FROM remote_agent_workflow_runs r WHERE r.item_id IS NOT NULL)
     WHERE n = 1
       AND CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.run_config') END IS NOT NULL`);
}

// How each recorded answerer's name was established, beside its name; see
// migrations/000_combined.sql. After addItemRunConfigs, which creates one of the tables.
function addAnswererProofColumns(db: Database): void {
  for (const [table, column] of [
    ['remote_agent_item_rulings', 'by_proof'],
    ['remote_agent_item_ends', 'by_proof'],
    ['remote_agent_item_links', 'by_proof'],
    ['remote_agent_item_links', 'ended_by_proof'],
    ['remote_agent_item_run_configs', 'by_proof'],
    ['remote_agent_item_asks', 'closed_by_proof'],
    ['remote_agent_attention_claims', 'by_proof'],
  ] as const)
    if (!columnNames(db, table).has(column))
      db.run(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
}

// Chat turn credentials on the operator-token table; see migrations/000_combined.sql.
function addTurnCredentialColumns(db: Database): void {
  const columns = columnNames(db, 'remote_agent_operator_tokens');
  if (!columns.has('user_id'))
    db.run('ALTER TABLE remote_agent_operator_tokens ADD COLUMN user_id TEXT');
  if (!columns.has('expires_at'))
    db.run('ALTER TABLE remote_agent_operator_tokens ADD COLUMN expires_at TEXT');
}

// The outcome a run completed with (#5660), and the indexes that read it; see migrations/000_combined.sql.
function addCompletedOutcomeColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_workflow_runs').has('completed_outcome')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN completed_outcome TEXT');
  }
  // The ended-run list (`endedRunsSql`): the runs that failed and those that completed with a
  // named outcome, each by when it ended. SQLite uses them only while that query spells the
  // expression and the predicate the same way. The first serves the run list's `endedAfter`,
  // which takes every ending. Here, after every column they read.
  const endedAt =
    'COALESCE(completed_at, CASE WHEN active_phase_started_at > started_at THEN active_phase_started_at ELSE started_at END)';
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended ON remote_agent_workflow_runs(${endedAt}, codebase_id)`
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended_failed ON remote_agent_workflow_runs(${endedAt}, codebase_id) WHERE (status = 'failed' OR (status = 'completed' AND outcome = 'failed'))`
  );
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended_named ON remote_agent_workflow_runs(${endedAt}, completed_outcome, codebase_id) WHERE status = 'completed' AND outcome IS NULL AND completed_outcome IS NOT NULL`
  );
}

// When run-file retention removed a run's files; see migrations/000_combined.sql.
function addFilesRetiredAtColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_workflow_runs').has('files_retired_at')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN files_retired_at TEXT');
  }
}

// When the process executing a run was last there; see migrations/000_combined.sql.
function addOwnerSeenAtColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_workflow_runs').has('owner_seen_at')) {
    db.run('ALTER TABLE remote_agent_workflow_runs ADD COLUMN owner_seen_at TEXT');
  }
}

// From when a browser takes the questions finished runs leave; see migrations/000_combined.sql. A
// row from before the column gets the time of the update, once: a later open finds the column.
function addWebPushAsksSinceColumn(db: Database): void {
  const table = 'remote_agent_web_push_subscriptions';
  if (columnNames(db, table).has('asks_since')) return;
  db.run(`ALTER TABLE ${table} ADD COLUMN asks_since TEXT`);
  db.run(`UPDATE ${table} SET asks_since = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`);
}

// Why the install hold was set; see migrations/000_combined.sql.
function addInstallHoldReasonColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_install_hold').has('reason')) {
    db.run('ALTER TABLE remote_agent_install_hold ADD COLUMN reason TEXT');
  }
}

// The refused receipt a retry receipt retries; see migrations/000_combined.sql.
function addRetriesReceiptColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_start_receipts').has('retries_receipt_id'))
    db.run('ALTER TABLE remote_agent_start_receipts ADD COLUMN retries_receipt_id TEXT');
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_start_receipts_retries_receipt_id
       ON remote_agent_start_receipts(retries_receipt_id) WHERE retries_receipt_id IS NOT NULL`
  );
}

// The file a `trigger fire` fired, kept with its receipt; see migrations/000_combined.sql.
function addFiredSourceColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_start_receipts').has('fired_source'))
    db.run('ALTER TABLE remote_agent_start_receipts ADD COLUMN fired_source TEXT');
}

// Whether a start's caller is still owed its outcome; see migrations/000_combined.sql.
function addAnswerOwedColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_start_receipts').has('answer_owed'))
    db.run('ALTER TABLE remote_agent_start_receipts ADD COLUMN answer_owed INTEGER');
}

// Which set of the install hold a row or an allow means; see migrations/000_combined.sql.
function addInstallHoldSetIdColumns(db: Database): void {
  if (!columnNames(db, 'remote_agent_install_hold').has('set_id'))
    db.run('ALTER TABLE remote_agent_install_hold ADD COLUMN set_id TEXT');
  if (!columnNames(db, 'remote_agent_hold_allows').has('excepts_install_set_id'))
    db.run('ALTER TABLE remote_agent_hold_allows ADD COLUMN excepts_install_set_id TEXT');
}

// The pull request a condition waits for; see migrations/000_combined.sql.
function addAwaitedPullRequestColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_until_holds').has('pull_request'))
    db.run('ALTER TABLE remote_agent_until_holds ADD COLUMN pull_request TEXT');
  db.run(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_until_holds_pull_request
       ON remote_agent_until_holds(item_id, pull_request) WHERE pull_request IS NOT NULL`
  );
}

// writer_via: the surface a state write outside a run came through; older rows came
// through the CLI. lease_*: a run's lease as of the revision; older rows have none.
function addStateRevisionColumns(db: Database): void {
  const cols = columnNames(db, 'remote_agent_state_revisions');
  if (!cols.size) return;
  for (const column of ['writer_via', 'lease_run_id', 'lease_node_path', 'lease_taken_at'])
    if (!cols.has(column))
      db.run(`ALTER TABLE remote_agent_state_revisions ADD COLUMN ${column} TEXT`);
}

// The model a persisted node session ran on (#5711); see migrations/000_combined.sql.
function addNodeSessionModelColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_workflow_node_sessions').has('model')) {
    db.run('ALTER TABLE remote_agent_workflow_node_sessions ADD COLUMN model TEXT');
  }
}

// The turn a run's node session ended on (#6471); see migrations/000_combined.sql.
function addRunNodeSessionTurnColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_workflow_run_node_sessions').has('provider_turn_id')) {
    db.run('ALTER TABLE remote_agent_workflow_run_node_sessions ADD COLUMN provider_turn_id TEXT');
  }
}

// The issue or pull request a wait names; see migrations/000_combined.sql.
function addItemWaitSubjectColumns(db: Database): void {
  const columns = columnNames(db, 'remote_agent_item_waits');
  if (!columns.has('subject_kind'))
    db.run('ALTER TABLE remote_agent_item_waits ADD COLUMN subject_kind TEXT');
  if (!columns.has('subject_number'))
    db.run('ALTER TABLE remote_agent_item_waits ADD COLUMN subject_number INTEGER');
}

// The form of a wait's `about` (a commit or a branch), and why an older binary never meets
// a branch wait; see migrations/000_combined.sql.
function addItemWaitAboutKindColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_item_waits').has('about_kind'))
    db.run(
      "ALTER TABLE remote_agent_item_waits ADD COLUMN about_kind TEXT NOT NULL DEFAULT 'commit'"
    );
}

// The commit a branch wait counts from; see migrations/000_combined.sql.
function addItemWaitSinceCommitColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_item_waits').has('since_commit'))
    db.run('ALTER TABLE remote_agent_item_waits ADD COLUMN since_commit TEXT');
}

// Why an open wait cannot end at the moment; see migrations/000_combined.sql.
function addItemWaitCannotEndReasonColumn(db: Database): void {
  if (!columnNames(db, 'remote_agent_item_waits').has('cannot_end_reason'))
    db.run('ALTER TABLE remote_agent_item_waits ADD COLUMN cannot_end_reason TEXT');
}

// The forge's number for an item's change, the change it belongs to, and the change that merged; see
// migrations/000_combined.sql.
function addItemChangeColumns(db: Database): void {
  const columns = columnNames(db, 'remote_agent_item_changes');
  if (!columns.has('number'))
    db.run('ALTER TABLE remote_agent_item_changes ADD COLUMN number INTEGER');
  if (!columns.has('number_of'))
    db.run('ALTER TABLE remote_agent_item_changes ADD COLUMN number_of TEXT');
  if (!columns.has('merged_change'))
    db.run('ALTER TABLE remote_agent_item_changes ADD COLUMN merged_change TEXT');
}

// The archive trigger copies an event row by position, and CREATE TABLE AS ran
// only once. Give the archive every column a later ADD COLUMN gave the events
// table, in the same order, so deleting an event never fails on a shape mismatch.
// The write transaction keeps a concurrent opener from adding the same column.
function alignEventArchiveColumns(db: Database): void {
  db.transaction(() => {
    const archived = columnNames(db, 'remote_agent_workflow_event_archive');
    for (const column of prepareAll<{ name: string; type: string }>(
      db,
      "PRAGMA table_info('remote_agent_workflow_events')"
    )) {
      if (!archived.has(column.name))
        db.run(
          `ALTER TABLE remote_agent_workflow_event_archive ADD COLUMN "${column.name}" ${column.type}`
        );
    }
  }).immediate();
}
