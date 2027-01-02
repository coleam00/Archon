-- Remote Coding Agent - Combined Schema
-- Description: Complete database schema (idempotent - safe to run multiple times)
--
-- Layout (load-bearing, not cosmetic — see the final section for why):
--   * CREATE TABLE and ALTER TABLE ... ADD COLUMN come first, in feature order.
--   * Everything that NAMES A COLUMN — every CREATE INDEX, every
--     COMMENT ON COLUMN — goes in the final "Indexes and column comments"
--     section, below every ADD COLUMN.
--
-- Table sections below define the schema; additive ALTER sections upgrade older installs.
-- See the final "Indexes and column comments" section after all column definitions.

-- ============================================================================
-- Table 1: Codebases
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_codebases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255) NOT NULL,
  repository_url VARCHAR(500),
  default_cwd VARCHAR(500) NOT NULL,
  default_branch VARCHAR(255),
  ai_assistant_type VARCHAR(20) DEFAULT 'claude',
  kind VARCHAR(10) NOT NULL DEFAULT 'repo' CHECK (kind IN ('repo', 'folder')),
  storage_key TEXT,
  allow_env_keys BOOLEAN NOT NULL DEFAULT FALSE,
  commands JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

COMMENT ON TABLE remote_agent_codebases IS
  'Repository metadata: name, URL, working directory, default branch, AI assistant type, and command paths (JSONB)';

-- ============================================================================
-- Table 1b: Codebase Env Vars
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_codebase_env_vars (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  codebase_id UUID NOT NULL REFERENCES remote_agent_codebases(id) ON DELETE CASCADE,
  key VARCHAR(255) NOT NULL,
  value TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(codebase_id, key)
);

COMMENT ON TABLE remote_agent_codebase_env_vars IS
  'Per-project env vars merged into Options.env on Claude SDK calls. Managed via Web UI or config.';

-- ============================================================================
-- Table 1c: Users (Archon identity, platform-agnostic)
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name VARCHAR(255),
  email VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

COMMENT ON TABLE remote_agent_users IS
  'Archon-internal user identity. Created on first sight by any adapter; populated via per-platform user-info lookups.';

-- ============================================================================
-- Table 1d: User Identities (per-platform mapping → users.id)
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_user_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
  platform VARCHAR(32) NOT NULL,
  platform_user_id VARCHAR(255) NOT NULL,
  platform_display_name VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(platform, platform_user_id)
);

COMMENT ON TABLE remote_agent_user_identities IS
  'Maps platform-native user IDs (Slack U-ids, Telegram chat ids, GitHub logins, Discord snowflakes) to Archon user UUIDs.';

-- ============================================================================
-- Table 2: Conversations
-- ============================================================================

-- A chat thread on one platform, or a run's own thread: its project, assistant and checkout.
CREATE TABLE IF NOT EXISTS remote_agent_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  platform_type VARCHAR(20) NOT NULL,
  platform_conversation_id VARCHAR(255) NOT NULL,
  codebase_id UUID REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
  cwd VARCHAR(500),
  ai_assistant_type VARCHAR(20) DEFAULT 'claude',
  isolation_env_id UUID,  -- FK added after isolation_environments table exists
  title VARCHAR(255),
  deleted_at TIMESTAMP WITH TIME ZONE,
  hidden BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(platform_type, platform_conversation_id)
);

-- ============================================================================
-- Table 3: Sessions
-- ============================================================================

-- Provider sessions of a conversation, one of them active, so a later message resumes it.
CREATE TABLE IF NOT EXISTS remote_agent_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
  codebase_id UUID REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
  ai_assistant_type VARCHAR(20) NOT NULL,
  assistant_session_id VARCHAR(255),
  active BOOLEAN DEFAULT true,
  metadata JSONB DEFAULT '{}'::jsonb,
  parent_session_id UUID REFERENCES remote_agent_sessions(id),
  transition_reason TEXT,
  ended_reason TEXT,
  started_at TIMESTAMP DEFAULT NOW(),
  ended_at TIMESTAMP
);

-- ============================================================================
-- Table 4: Isolation Environments
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_isolation_environments (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  codebase_id           UUID NOT NULL REFERENCES remote_agent_codebases(id) ON DELETE CASCADE,

  -- Workflow identification (what work this is for)
  workflow_type         TEXT NOT NULL,        -- 'issue', 'pr', 'review', 'thread', 'task'
  workflow_id           TEXT NOT NULL,        -- '42', 'pr-99', 'thread-abc123'

  -- Implementation details
  provider              TEXT NOT NULL DEFAULT 'worktree',
  working_path          TEXT NOT NULL,        -- Actual filesystem path
  branch_name           TEXT NOT NULL,        -- Git branch name

  -- Lifecycle
  status                TEXT NOT NULL DEFAULT 'active',  -- 'active', 'destroyed'
  created_at            TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  created_by_platform   TEXT,                 -- 'github', 'slack', etc.

  -- Cross-reference metadata (for linking)
  metadata              JSONB DEFAULT '{}'
);

-- Add FK from conversations to isolation_environments (deferred to avoid circular dependency)
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS isolation_env_id UUID
    REFERENCES remote_agent_isolation_environments(id) ON DELETE SET NULL;

COMMENT ON TABLE remote_agent_isolation_environments IS
  'Work-centric isolated environments with independent lifecycle';

-- ============================================================================
-- Table 5: Workflow Runs
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_workflow_runs (
  origin JSONB,
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_name VARCHAR(255) NOT NULL,
  conversation_id UUID REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
  codebase_id UUID REFERENCES remote_agent_codebases(id) ON DELETE SET NULL,
  current_step_index INTEGER,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',  -- pending, running, completed, failed, cancelled, paused
  outcome VARCHAR(20) CHECK (outcome IN ('succeeded', 'failed')),
  user_message TEXT NOT NULL,
  metadata JSONB DEFAULT '{}',
  parent_conversation_id UUID REFERENCES remote_agent_conversations(id) ON DELETE SET NULL,
  parent_run_id UUID REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
  adopted_from_run_id UUID REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
  started_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  active_phase_started_at TIMESTAMP WITH TIME ZONE,
  completed_at TIMESTAMP WITH TIME ZONE,
  last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  working_path TEXT,
  output_root TEXT,
  checkout_baseline JSONB
);

COMMENT ON TABLE remote_agent_workflow_runs IS
  'Tracks workflow execution state for resumption and observability';

-- ============================================================================
-- Table 6: Workflow Events
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_workflow_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_run_id UUID NOT NULL REFERENCES remote_agent_workflow_runs(id) ON DELETE CASCADE,
  event_order BIGINT,
  event_type VARCHAR(50) NOT NULL,
  step_index INTEGER,
  step_name VARCHAR(255),
  data JSONB DEFAULT '{}',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

COMMENT ON TABLE remote_agent_workflow_events IS
  'Lean UI-relevant workflow events for observability (step transitions, artifacts, errors)';

-- ============================================================================
-- Workflow run node sessions (private same-run session lineage)
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_workflow_run_node_sessions (
  workflow_run_id UUID NOT NULL REFERENCES remote_agent_workflow_runs(id) ON DELETE CASCADE,
  node_id VARCHAR(255) NOT NULL,
  provider VARCHAR(50) NOT NULL,
  provider_session_id TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  PRIMARY KEY (workflow_run_id, node_id)
);

COMMENT ON TABLE remote_agent_workflow_run_node_sessions IS
  'Private provider session handles produced by top-level nodes within one workflow run. Cascades with the owning run and is never exposed through run or event APIs.';

-- ============================================================================
-- Workflow node sessions (persist_session opt-in across re-runs)
-- ============================================================================

CREATE TABLE IF NOT EXISTS remote_agent_workflow_node_sessions (
  workflow_name VARCHAR(255) NOT NULL,
  node_id VARCHAR(255) NOT NULL,
  scope_key TEXT NOT NULL,
  provider VARCHAR(50) NOT NULL,
  provider_session_id TEXT NOT NULL,
  last_run_id UUID REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  PRIMARY KEY (workflow_name, node_id, scope_key, provider)
);

COMMENT ON TABLE remote_agent_workflow_node_sessions IS
  'Per-node provider session IDs persisted across workflow re-runs. Keyed by (workflow, node, scope, provider). Scope is the launching conversation UUID for persist_session, or item:<item_id> for context: same. No cascade on conversation delete (soft delete + never-reused UUID = harmless orphans); a future hard-delete path must delete by scope_key.';

-- ============================================================================
-- Table 7: Messages
-- ============================================================================

-- The messages of a conversation, kept so the console can show it again.
CREATE TABLE IF NOT EXISTS remote_agent_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES remote_agent_conversations(id) ON DELETE CASCADE,
  role VARCHAR(20) NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT NOW()
);

-- ============================================================================
-- Cleanup: Drop legacy objects from older schemas
-- ============================================================================

-- Drop command_templates table (replaced by file-based commands in .archon/commands)
DROP TABLE IF EXISTS remote_agent_command_templates;
DROP INDEX IF EXISTS idx_remote_agent_command_templates_name;

-- Drop legacy columns from conversations (if upgrading from older schema)
ALTER TABLE remote_agent_conversations DROP COLUMN IF EXISTS worktree_path;
ALTER TABLE remote_agent_conversations DROP COLUMN IF EXISTS isolation_env_id_legacy;
ALTER TABLE remote_agent_conversations DROP COLUMN IF EXISTS isolation_provider;
DROP INDEX IF EXISTS idx_conversations_isolation;

-- Drop legacy constraint from isolation_environments (if upgrading from older schema)
ALTER TABLE remote_agent_isolation_environments
  DROP CONSTRAINT IF EXISTS unique_workflow;

-- ============================================================================
-- Idempotent ALTER statements for upgrading existing databases
-- (These are no-ops on fresh installs since columns exist in CREATE TABLE above)
-- ============================================================================

-- From migration 006: isolation_env_id + last_activity_at on conversations
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS isolation_env_id UUID
    REFERENCES remote_agent_isolation_environments(id) ON DELETE SET NULL;
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();

-- From migration 009: last_activity_at on workflow_runs
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMP WITH TIME ZONE DEFAULT NOW();

-- From migration 010: parent_session_id + transition_reason on sessions
ALTER TABLE remote_agent_sessions
  ADD COLUMN IF NOT EXISTS parent_session_id UUID REFERENCES remote_agent_sessions(id);
ALTER TABLE remote_agent_sessions
  ADD COLUMN IF NOT EXISTS transition_reason TEXT;

-- From migration 013: title + deleted_at on conversations
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS title VARCHAR(255);
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP WITH TIME ZONE;

-- From migration 015: parent_conversation_id + hidden
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS parent_conversation_id UUID
    REFERENCES remote_agent_conversations(id) ON DELETE SET NULL;
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS hidden BOOLEAN DEFAULT FALSE;

-- From migration 016: ended_reason on sessions
ALTER TABLE remote_agent_sessions
  ADD COLUMN IF NOT EXISTS ended_reason TEXT;

-- From migration 021: allow_env_keys on codebases
ALTER TABLE remote_agent_codebases
  ADD COLUMN IF NOT EXISTS allow_env_keys BOOLEAN NOT NULL DEFAULT FALSE;

-- From migration 023: detected default branch on codebases
ALTER TABLE remote_agent_codebases
  ADD COLUMN IF NOT EXISTS default_branch VARCHAR(255);

-- From migration 024: project kind discriminator ('repo' | 'folder').
-- Folder projects are non-git workspaces (multi-repo roots or plain ops folders)
-- that run in place with named artifact/log storage under _folder/<slug>/.
ALTER TABLE remote_agent_codebases
  ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'repo';

-- A project's recorded storage identity (owner/repo, _local/<dir>, _folder/<slug>).
-- No backfill: NULL means it is derived from the project's name and path.
ALTER TABLE remote_agent_codebases
  ADD COLUMN IF NOT EXISTS storage_key TEXT;

-- User identity foreign keys (nullable on the four primary tables).
-- All FKs use ON DELETE SET NULL so future user deletion never cascades destructively.
ALTER TABLE remote_agent_conversations
  ADD COLUMN IF NOT EXISTS user_id UUID
    REFERENCES remote_agent_users(id) ON DELETE SET NULL;
ALTER TABLE remote_agent_messages
  ADD COLUMN IF NOT EXISTS user_id UUID
    REFERENCES remote_agent_users(id) ON DELETE SET NULL;
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS user_id UUID
    REFERENCES remote_agent_users(id) ON DELETE SET NULL;
ALTER TABLE remote_agent_isolation_environments
  ADD COLUMN IF NOT EXISTS created_by_user_id UUID
    REFERENCES remote_agent_users(id) ON DELETE SET NULL;

-- Run-tree parent (#2121 Phase 2): a `workflow:` sub-run links back to the run
-- that spawned it. Self-referential FK, ON DELETE SET NULL so deleting a parent
-- orphans children rather than cascade-deleting their audit trail. First
-- self-referential FK on this table — declared identically on SQLite (sqlite.ts).
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS parent_run_id UUID
    REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL;

-- Durable output root (#2200): the resolved `~/.archon/workspaces/<project>/`
-- directory this run's artifacts, logs, and state live under, written once at
-- run start. Readers prefer it and only re-derive from codebase identity when
-- it is NULL (pre-existing rows), so historical artifacts stay addressable
-- across a codebase rename (#1192). Declared identically on SQLite (sqlite.ts).
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS output_root TEXT;

-- Run checkout baseline (#3305): the checkout observation taken once when the run
-- won its execution claim, before its first node. Write-once; NULL means not
-- recorded (runs from before the column, or runs that never started). Declared
-- identically on SQLite (sqlite.ts) as TEXT holding the same JSON.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS checkout_baseline JSONB;
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS active_phase_started_at TIMESTAMP WITH TIME ZONE;

-- Between-run continuation (#2747): the terminal run whose estate (worktree/
-- branch + artifacts-by-reference) this run explicitly adopted. Mirrors
-- `parent_run_id` exactly — nullable, self-referential, SET NULL — and like it
-- is written once at run creation, never on resume. Reverse lookup (`adopted_by`)
-- reads the same column; no second column. Declared identically on SQLite.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS adopted_from_run_id UUID
    REFERENCES remote_agent_workflow_runs(id) ON DELETE SET NULL;

-- Authored workflow verdict (#2618), independent from lifecycle status. Nullable
-- means undeclared or not yet authored; no default/backfill so historical rows
-- remain unknown rather than being reinterpreted from current workflow YAML.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS outcome VARCHAR(20)
    CHECK (outcome IN ('succeeded', 'failed'));

-- From PR-C: per-user GitHub user-to-server tokens (device flow), encrypted at rest.
-- One row per Archon user; cascades on user deletion. github_user_id is the
-- numeric anchor for the commit no-reply email (survives username changes).
CREATE TABLE IF NOT EXISTS remote_agent_user_github_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
  github_user_id BIGINT NOT NULL,
  github_login VARCHAR(255) NOT NULL,
  access_token_encrypted TEXT NOT NULL,
  refresh_token_encrypted TEXT,
  access_token_expires_at TIMESTAMP WITH TIME ZONE,
  refresh_token_expires_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(user_id)
);

-- Phase 2: per-user AI-provider credentials (BYO API key + subscription login),
-- encrypted at rest with the existing token-crypto key. One row per
-- (user_id, provider); cascades on user deletion. Exactly one of
-- api_key_encrypted / oauth_creds_encrypted is populated per row; `kind`
-- records which. Gated on TOKEN_ENCRYPTION_KEY at the application layer.
CREATE TABLE IF NOT EXISTS remote_agent_user_provider_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
  provider VARCHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  api_key_encrypted TEXT,
  oauth_creds_encrypted TEXT,
  label VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(user_id, provider)
);

-- Vendor rows win conflicts with legacy rows, then remaining legacy rows are
-- renamed. sqlite-migrations.test.ts executes this portable DML against every
-- alias in the provider catalog to enforce conformance with the SQLite repair.
DELETE FROM remote_agent_user_provider_keys
WHERE provider IN ('claude', 'codex', 'copilot', 'azure-openai-responses')
  AND EXISTS (
    SELECT 1 FROM remote_agent_user_provider_keys v
    WHERE v.user_id = remote_agent_user_provider_keys.user_id
      AND v.provider = CASE remote_agent_user_provider_keys.provider
        WHEN 'claude' THEN 'anthropic'
        WHEN 'codex' THEN 'openai'
        WHEN 'copilot' THEN 'github-copilot'
        WHEN 'azure-openai-responses' THEN 'azure'
      END
  );
UPDATE remote_agent_user_provider_keys SET provider = 'anthropic' WHERE provider = 'claude';
UPDATE remote_agent_user_provider_keys SET provider = 'openai' WHERE provider = 'codex';
UPDATE remote_agent_user_provider_keys SET provider = 'github-copilot' WHERE provider = 'copilot';
UPDATE remote_agent_user_provider_keys SET provider = 'azure' WHERE provider = 'azure-openai-responses';

-- Phase 3: per-user AI preferences (model tiers, @custom aliases, default
-- assistant). NON-encrypted — model names are not secrets (mirrors
-- codebase_env_vars, not the provider-key store). One row per user; cascades
-- on user deletion. `tiers` / `aliases` are JSON-as-TEXT (parsed in the
-- store layer so SQLite and Postgres behave identically).
CREATE TABLE IF NOT EXISTS remote_agent_user_ai_prefs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
  tiers TEXT,
  aliases TEXT,
  default_provider VARCHAR(64),
  default_model VARCHAR(255),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(user_id)
);

-- #1998: per-user default CHAT model, written atomically with
-- default_provider (a model pin is only meaningful for the provider it was
-- set with). Idempotent upgrade for installs that created the table before
-- this column existed.
ALTER TABLE remote_agent_user_ai_prefs
  ADD COLUMN IF NOT EXISTS default_model VARCHAR(255);

-- #6520: named AI credentials. The install holds several credentials per vendor, each
-- under a name, encrypted at rest like the per-user rows above (`kind` says which
-- ciphertext is set). Which one a run spends is a default: the install's per vendor
-- (project_key NULL), or a project's, which then never falls back to the install's.
-- A default names its credential by name, with no foreign key: a default whose
-- credential was removed survives, so the runs it covers refuse instead of falling back.
-- `vendor` has no CHECK, so another vendor needs no schema change.
CREATE TABLE IF NOT EXISTS remote_agent_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor VARCHAR(64) NOT NULL,
  name VARCHAR(64) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  api_key_encrypted TEXT,
  oauth_creds_encrypted TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE(vendor, name)
);
-- Which credential the install (project_key NULL) or one project spends per vendor, by name.
CREATE TABLE IF NOT EXISTS remote_agent_credential_defaults (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor VARCHAR(64) NOT NULL,
  project_key TEXT,
  credential_name VARCHAR(64) NOT NULL,
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
-- Each per-user row above adopted as a named credential, once (see
-- packages/core/src/db/credential-adoption.ts, whose SQL this is, verbatim).
CREATE TABLE IF NOT EXISTS remote_agent_credential_adoptions (
  source_id UUID PRIMARY KEY,
  adopted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
-- `archon home recreate-tables` names the tables it recreates in archon.lost_tables, for this
-- transaction. An empty adoptions table is then a lost record, not a first upgrade: every key
-- counts as adopted, so a credential the operator removed does not come back.
INSERT INTO remote_agent_credential_adoptions (source_id)
SELECT k.id FROM remote_agent_user_provider_keys k
 WHERE 'remote_agent_credential_adoptions' = ANY (
   string_to_array(current_setting('archon.lost_tables', true), ','));
INSERT INTO remote_agent_credentials
  (id, vendor, name, kind, api_key_encrypted, oauth_creds_encrypted)
SELECT k.id, k.provider,
  CASE WHEN n.slug <> '' AND length(n.slug) <= 64 AND NOT EXISTS (
      SELECT 1 FROM remote_agent_user_provider_keys k2
      JOIN remote_agent_users u ON u.id = k2.user_id
      WHERE k2.provider = k.provider AND k2.id <> k.id AND lower(replace(trim(COALESCE(u.display_name, '')), ' ', '-')) = n.slug
    ) THEN n.slug ELSE CAST(k.user_id AS TEXT) END,
  k.kind, k.api_key_encrypted, k.oauth_creds_encrypted
FROM remote_agent_user_provider_keys k
JOIN (SELECT u.id, lower(replace(trim(COALESCE(u.display_name, '')), ' ', '-')) AS slug FROM remote_agent_users u) n ON n.id = k.user_id
WHERE NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_adoptions a WHERE a.source_id = k.id
  )
ON CONFLICT DO NOTHING;
INSERT INTO remote_agent_credential_defaults (vendor, project_key, credential_name, set_by)
SELECT c.vendor, NULL, c.name, 'adoption'
FROM remote_agent_credentials c
JOIN remote_agent_user_provider_keys k ON k.id = c.id
WHERE NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_adoptions a WHERE a.source_id = k.id
  )
  AND (SELECT COUNT(*) FROM remote_agent_user_provider_keys k3 WHERE k3.provider = c.vendor) = 1
  AND NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_defaults d
    WHERE d.vendor = c.vendor AND d.project_key IS NULL
  );
INSERT INTO remote_agent_credential_adoptions (source_id)
SELECT k.id FROM remote_agent_user_provider_keys k WHERE NOT EXISTS (
    SELECT 1 FROM remote_agent_credential_adoptions a WHERE a.source_id = k.id
  );
-- Named operator tokens (`archon operator token create`): a request that sends one as
-- `Authorization: Bearer <token>` acts as the operator under `name`. token_hash is the hex
-- SHA-256 of the token, never the token itself; revoking a token deletes its row. Names may
-- repeat, so a token can be rotated under the same name.
-- A row with expires_at set is a chat turn's credential instead (`archon_turn_` prefix): it
-- names the chatting user (user_id, NULL for an unidentified sender), lives only for that turn,
-- and is never listed, revoked by id or accepted as an operator token. user_id has no foreign
-- key, so deleting a user never fails on a live turn's row.
CREATE TABLE IF NOT EXISTS remote_agent_operator_tokens (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- Web auth (opt-in): role on the canonical user + Better Auth tables
-- ============================================================================
--
-- Keep 'admin' for older writers and existing rows. New writers explicitly
-- insert 'member'; SQLite cannot change a column default without a table rebuild.
ALTER TABLE remote_agent_users
  ADD COLUMN IF NOT EXISTS role VARCHAR(16) NOT NULL DEFAULT 'admin';

-- Lifecycle ordering (#2359 follow-up): timestamps can tie, especially on
-- SQLite (one-second precision), so a database-assigned order breaks the tie and
-- preserves event chronology. `id` cannot serve this role — it is a random UUID,
-- not monotonic.
--
-- Deliberately a plain column plus a sequence DEFAULT, NOT `GENERATED ... AS
-- IDENTITY`. Adding an identity column REWRITES the whole table under ACCESS
-- EXCLUSIVE (verified on postgres:18: relfilenode changes), and this is the
-- largest table in the schema while the schema auto-applies on startup — that is
-- a boot-time stall proportional to event history. ADD COLUMN with no default is
-- metadata-only, and SET DEFAULT afterwards applies to future inserts only.
--
-- It also keeps both databases honest: existing rows stay NULL on Postgres AND
-- SQLite, so the COALESCE(event_order, 0) fallback in read queries behaves
-- identically. An identity column would have back-filled Postgres rows (1, 2,
-- 3...) while SQLite left them NULL.
ALTER TABLE remote_agent_workflow_events
  ADD COLUMN IF NOT EXISTS event_order BIGINT;
CREATE SEQUENCE IF NOT EXISTS remote_agent_workflow_events_event_order_seq
  OWNED BY remote_agent_workflow_events.event_order;
ALTER TABLE remote_agent_workflow_events
  ALTER COLUMN event_order SET DEFAULT nextval('remote_agent_workflow_events_event_order_seq');

-- Both dialects retain the committed head after event deletion. PostgreSQL
-- draws final positions from its sequence, beyond values reserved by defaults;
-- SQLite allocates from this row under its single writer.
CREATE TABLE IF NOT EXISTS remote_agent_workflow_event_sequence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value BIGINT NOT NULL DEFAULT 0
);
INSERT INTO remote_agent_workflow_event_sequence (id, value)
  SELECT 1, COALESCE(MAX(event_order), 0) FROM remote_agent_workflow_events
  ON CONFLICT (id) DO UPDATE
    SET value = GREATEST(remote_agent_workflow_event_sequence.value, EXCLUDED.value);

-- Retain removed payloads independently of current-state recovery; old-run cleanup and event retention purge expired archive copies.
-- Derive the row shape from its owner; no foreign key may cascade into the feed.
CREATE TABLE IF NOT EXISTS remote_agent_workflow_event_archive AS
  SELECT * FROM remote_agent_workflow_events WHERE false;
CREATE OR REPLACE FUNCTION archon_archive_workflow_event() RETURNS trigger AS $$
BEGIN
  INSERT INTO remote_agent_workflow_event_archive SELECT (OLD).*;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS archon_workflow_event_archive ON remote_agent_workflow_events;
CREATE TRIGGER archon_workflow_event_archive
  BEFORE DELETE ON remote_agent_workflow_events
  FOR EACH ROW EXECUTE FUNCTION archon_archive_workflow_event();

-- An order is never given twice, also after one of these tables was lost and recreated: the
-- head covers the archive, and the sequence, which goes with the events table that owns it,
-- continues after the head. A complete store changes nothing here. The ALTER TABLE above
-- locks out every writer that could draw from the sequence meanwhile.
UPDATE remote_agent_workflow_event_sequence
   SET value = archived.head
  FROM (SELECT MAX(event_order) AS head FROM remote_agent_workflow_event_archive) archived
 WHERE id = 1 AND value < archived.head;
SELECT setval('remote_agent_workflow_events_event_order_seq', head.value)
  FROM remote_agent_workflow_event_sequence head, remote_agent_workflow_events_event_order_seq seq
 WHERE head.id = 1
   AND (head.value > seq.last_value OR (head.value = seq.last_value AND NOT seq.is_called));

-- Deferred on purpose: the global ordering lock is taken only after the writer
-- has acquired its other locks, avoiding deadlocks with other event writers.
-- Allocation and the high-water update commit atomically with the event rows.
CREATE OR REPLACE FUNCTION archon_assign_workflow_event_order() RETURNS trigger AS $$
DECLARE
  assigned_order BIGINT;
BEGIN
  -- 3334 is arbitrary; it only has to differ from the schema lock (1796).
  PERFORM pg_advisory_xact_lock(3334);
  UPDATE remote_agent_workflow_event_sequence
    SET value = nextval('remote_agent_workflow_events_event_order_seq')
    WHERE id = 1 RETURNING value INTO assigned_order;
  UPDATE remote_agent_workflow_events
     SET event_order = assigned_order
   WHERE id = NEW.id;
  IF NOT FOUND THEN
    UPDATE remote_agent_workflow_event_archive
       SET event_order = assigned_order
     WHERE event_order = NEW.event_order AND id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS archon_workflow_event_order ON remote_agent_workflow_events;
CREATE CONSTRAINT TRIGGER archon_workflow_event_order
  AFTER INSERT ON remote_agent_workflow_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION archon_assign_workflow_event_order();

-- The install's attention sequence: advanced by a trigger on every table the attention
-- readers read, which also NOTIFYs, so a waiter wakes when the list may have changed. The
-- triggers are generated in TypeScript (packages/core/src/db/adapters/attention-sequence-sql.ts)
-- and applied with the workflow-event NOTIFY trigger.
CREATE SEQUENCE IF NOT EXISTS remote_agent_attention_sequence;

-- ============================================================================
-- Schema vintage (#2316)
-- ============================================================================
--
-- Which Archon build created this database, and which last applied schema to it.
-- Diagnostic only — nothing gates, refuses, or warns on these values. Single row
-- (id = 1); the row's VALUES are written by the adapters from APP_VERSION
-- (packages/core/src/db/schema-version.ts) so the version string has exactly one
-- source of truth. created_app_version is NULL for databases that predate this
-- table and is never back-filled with a guess. schema_fingerprint is separate,
-- adapter-owned completion metadata, not diagnostic vintage.
CREATE TABLE IF NOT EXISTS remote_agent_schema_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  created_app_version VARCHAR(64),
  app_version VARCHAR(64) NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  applied_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  schema_fingerprint TEXT
);
ALTER TABLE remote_agent_schema_version ADD COLUMN IF NOT EXISTS schema_fingerprint TEXT;

-- State documents of a project or the install: one row per revision, never updated.
CREATE TABLE IF NOT EXISTS remote_agent_state_revisions (
  project_key TEXT NOT NULL,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  value TEXT,
  operation TEXT NOT NULL,
  writer_kind TEXT NOT NULL CHECK (writer_kind IN ('run', 'operator')),
  writer_run_id TEXT,
  writer_node_path TEXT,
  writer_identity TEXT,
  writer_via TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  lease_run_id TEXT,
  lease_node_path TEXT,
  lease_taken_at TIMESTAMP WITH TIME ZONE,
  PRIMARY KEY (project_key, name, revision)
);

-- One row per delivery, fire or start that arrived, unique per source, so a repeat starts nothing.
CREATE TABLE IF NOT EXISTS remote_agent_start_receipts (
  id UUID PRIMARY KEY,
  source_instance_id TEXT NOT NULL,
  delivery_id TEXT,
  content_digest TEXT NOT NULL,
  received_at TIMESTAMP WITH TIME ZONE NOT NULL,
  occurred_at TIMESTAMP WITH TIME ZONE,
  source_actor TEXT,
  outcome VARCHAR(20) NOT NULL CHECK (outcome IN ('matched', 'unmatched', 'unsupported', 'malformed')),
  reason TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  UNIQUE(source_instance_id, delivery_id)
);

-- What each receipt starts: one row per binding, from the recorded intent to the run or refusal.
CREATE TABLE IF NOT EXISTS remote_agent_start_receipt_bindings (
  receipt_id UUID NOT NULL REFERENCES remote_agent_start_receipts(id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL,
  binding_revision TEXT,
  host_id TEXT,
  intent TEXT,
  event_input_names TEXT,
  item_key TEXT,
  checkout_from TEXT,
  preparation_status VARCHAR(20) NOT NULL CHECK (preparation_status IN ('pending', 'preparing', 'failed', 'rejected', 'unmatched', 'complete')),
  preparation_owner TEXT,
  preparation_process TEXT,
  preparation_error TEXT,
  forge_refusal TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  PRIMARY KEY (receipt_id, binding_id)
);

-- A named resource and how many runs may hold it at once.
CREATE TABLE IF NOT EXISTS remote_agent_resource_slots (
  resource_key TEXT PRIMARY KEY,
  capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity >= 1),
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- The install hold (#5911): a row means no new run is admitted until an operator lifts it.
CREATE TABLE IF NOT EXISTS remote_agent_install_hold (
  id TEXT PRIMARY KEY,
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
ALTER TABLE remote_agent_install_hold ADD COLUMN IF NOT EXISTS reason TEXT;
-- One value per set of the install hold, so a lift or an allow can name the set it means; the
-- row's id is always 'install', and set_at can repeat. NULL on a row an older binary wrote.
ALTER TABLE remote_agent_install_hold ADD COLUMN IF NOT EXISTS set_id TEXT;

-- Who holds a slot of a resource now, with the process that owns the holder.
CREATE TABLE IF NOT EXISTS remote_agent_resource_slot_holders (
  resource_key TEXT NOT NULL REFERENCES remote_agent_resource_slots(resource_key),
  holder_kind VARCHAR(10) NOT NULL CHECK (holder_kind IN ('run', 'attempt')),
  holder_id TEXT NOT NULL,
  acquired_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  -- The owner process of an 'attempt' holder; NULL for 'run' holders.
  owner_host TEXT,
  owner_pid INTEGER,
  owner_instance TEXT,
  PRIMARY KEY (resource_key, holder_kind, holder_id)
);

-- Starts that wait for a slot, a checkout, a hold or the run limit, with their prepared launch.
CREATE TABLE IF NOT EXISTS remote_agent_resource_start_requests (
  id UUID PRIMARY KEY,
  queue_position BIGSERIAL NOT NULL UNIQUE,
  resource_key TEXT NOT NULL REFERENCES remote_agent_resource_slots(resource_key),
  host_id TEXT NOT NULL,
  overlap_policy VARCHAR(10) NOT NULL CHECK (overlap_policy IN ('skip', 'queue')),
  status VARCHAR(12) NOT NULL CHECK (status IN ('queued', 'admitted', 'skipped', 'withdrawn')),
  blocker_run_id UUID,
  blocker_kind VARCHAR(10) CHECK (blocker_kind IN ('run', 'request')),
  launch TEXT NOT NULL,
  receipt_id UUID,
  binding_id TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  admitted_at TIMESTAMP WITH TIME ZONE,
  FOREIGN KEY (receipt_id, binding_id) REFERENCES remote_agent_start_receipt_bindings(receipt_id, binding_id) ON DELETE SET NULL
);

-- Host drain outcomes (#7931): one row per host whose drain failed, kept while it keeps
-- failing (outcome_at is when it started) and set to 'ok' by the next drain that succeeds.
-- A host that never failed has no row, so a healthy drain writes nothing. Attention lists a
-- failed host while starts are queued on it.
CREATE TABLE IF NOT EXISTS remote_agent_host_drains (
  host_id TEXT PRIMARY KEY,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'failed')),
  cause TEXT,
  outcome_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  CHECK ((outcome = 'failed') = (cause IS NOT NULL))
);

-- Provider-attempt holders on the shared resource slot (#2816): owner process
-- columns, and the holder-kind CHECK widened from ('run'). Unreleased dev databases
-- created the narrow CHECK; re-adding the named constraint converges them. Every
-- existing row is a 'run' holder, so the new constraint always validates.
ALTER TABLE remote_agent_resource_slot_holders
  ADD COLUMN IF NOT EXISTS owner_host TEXT;
ALTER TABLE remote_agent_resource_slot_holders
  ADD COLUMN IF NOT EXISTS owner_pid INTEGER;
ALTER TABLE remote_agent_resource_slot_holders
  ADD COLUMN IF NOT EXISTS owner_instance TEXT;
ALTER TABLE remote_agent_resource_slot_holders
  DROP CONSTRAINT IF EXISTS remote_agent_resource_slot_holders_holder_kind_check;
ALTER TABLE remote_agent_resource_slot_holders
  ADD CONSTRAINT remote_agent_resource_slot_holders_holder_kind_check
    CHECK (holder_kind IN ('run', 'attempt'));

COMMENT ON TABLE remote_agent_schema_version IS
  'Diagnostic schema vintage: the Archon build that created this database and the one that last applied schema to it.';

-- Better Auth tables (PostgreSQL only). Generated by `@better-auth/cli generate`
-- against packages/server/src/auth/instance.ts (modelName-renamed to the
-- `remote_agent_auth_*` prefix), then made idempotent with IF NOT EXISTS so the
-- bundled-schema auto-apply on startup converges. Better Auth owns these tables
-- and the column shape (text ids, camelCase columns) — Archon never queries them
-- directly; a session is mapped to the canonical remote_agent_users row via
-- user_identities('web', <betterAuthUserId>). Always created on Postgres (the
-- IF NOT EXISTS apply runs on every boot); populated only when web auth is
-- enabled (BETTER_AUTH_SECRET + DATABASE_URL), harmless empty tables otherwise.
CREATE TABLE IF NOT EXISTS remote_agent_auth_user (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL,
  "image" text,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_session (
  "id" text NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_account (
  "id" text NOT NULL PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_verification (
  "id" text NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "updatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL
);

-- Better Auth JWT and OAuth-provider tables (generated by better-auth@1.7.30 from the
-- jwt() and mcp() plugins in packages/server/src/auth/instance.ts, same prefix and
-- IF NOT EXISTS treatment as above). Populated only when /mcp offers OAuth sign-in
-- (web login plus a root ARCHON_PUBLIC_URL); empty otherwise.
CREATE TABLE IF NOT EXISTS remote_agent_auth_jwks (
  "id" text NOT NULL PRIMARY KEY,
  "publicKey" text NOT NULL,
  "privateKey" text NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "expiresAt" timestamptz,
  "alg" text,
  "crv" text
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_client (
  "id" text NOT NULL PRIMARY KEY,
  "clientId" text NOT NULL UNIQUE,
  "clientSecret" text,
  "clientDiscoveryId" text,
  "disabled" boolean,
  "skipConsent" boolean,
  "enableEndSession" boolean,
  "subjectType" text,
  "scopes" jsonb,
  "clientCredentialsScopes" jsonb,
  "userId" text REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "name" text,
  "uri" text,
  "icon" text,
  "contacts" jsonb,
  "tos" text,
  "policy" text,
  "softwareId" text,
  "softwareVersion" text,
  "softwareStatement" text,
  "redirectUris" jsonb NOT NULL,
  "postLogoutRedirectUris" jsonb,
  "backchannelLogoutUri" text,
  "backchannelLogoutSessionRequired" boolean,
  "tokenEndpointAuthMethod" text,
  "applicationType" text,
  "jwks" text,
  "jwksUri" text,
  "grantTypes" jsonb,
  "responseTypes" jsonb,
  "requirePKCE" boolean,
  "dpopBoundAccessTokens" boolean,
  "referenceId" text,
  "metadata" jsonb
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_resource (
  "id" text NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL UNIQUE,
  "name" text NOT NULL,
  "accessTokenTtl" integer,
  "refreshTokenTtl" integer,
  "signingAlgorithm" text,
  "signingKeyId" text,
  "allowedScopes" jsonb,
  "customClaims" jsonb,
  "dpopBoundAccessTokensRequired" boolean,
  "disabled" boolean,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "policyVersion" integer,
  "metadata" jsonb
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_client_resource (
  "id" text NOT NULL PRIMARY KEY,
  "clientId" text NOT NULL REFERENCES remote_agent_auth_oauth_client ("clientId") ON DELETE CASCADE,
  "resourceId" text NOT NULL REFERENCES remote_agent_auth_oauth_resource ("identifier") ON DELETE CASCADE,
  "metadata" jsonb,
  "createdAt" timestamptz
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_refresh_token (
  "id" text NOT NULL PRIMARY KEY,
  "token" text NOT NULL UNIQUE,
  "clientId" text NOT NULL REFERENCES remote_agent_auth_oauth_client ("clientId") ON DELETE CASCADE,
  "sessionId" text REFERENCES remote_agent_auth_session ("id") ON DELETE SET NULL,
  "userId" text NOT NULL REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE,
  "referenceId" text,
  "authorizationCodeId" text,
  "resources" jsonb,
  "requestedUserInfoClaims" jsonb,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "revoked" timestamptz,
  "rotatedAt" timestamptz,
  "rotationReplayResponse" text,
  "rotationReplayExpiresAt" timestamptz,
  "authTime" timestamptz,
  "confirmation" jsonb,
  "scopes" jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_access_token (
  "id" text NOT NULL PRIMARY KEY,
  "token" text NOT NULL UNIQUE,
  "clientId" text NOT NULL REFERENCES remote_agent_auth_oauth_client ("clientId") ON DELETE CASCADE,
  "sessionId" text REFERENCES remote_agent_auth_session ("id") ON DELETE SET NULL,
  "userId" text REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE,
  "referenceId" text,
  "authorizationCodeId" text,
  "resources" jsonb,
  "requestedUserInfoClaims" jsonb,
  "refreshId" text REFERENCES remote_agent_auth_oauth_refresh_token ("id") ON DELETE CASCADE,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "revoked" timestamptz,
  "confirmation" jsonb,
  "scopes" jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_consent (
  "id" text NOT NULL PRIMARY KEY,
  "clientId" text NOT NULL REFERENCES remote_agent_auth_oauth_client ("clientId") ON DELETE CASCADE,
  "userId" text REFERENCES remote_agent_auth_user ("id") ON DELETE CASCADE,
  "referenceId" text,
  "resources" jsonb,
  "requestedUserInfoClaims" jsonb,
  "scopes" jsonb NOT NULL,
  "createdAt" timestamptz NOT NULL,
  "updatedAt" timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS remote_agent_auth_oauth_client_assertion (
  "id" text NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL
);

-- Optional provenance leaves shipped conversation columns valid for older writers.
ALTER TABLE remote_agent_workflow_runs ADD COLUMN IF NOT EXISTS origin JSONB;

-- Names of a binding's event-derived inputs, kept beside the intent: older binaries
-- parse `intent` strictly and would refuse an extra key.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS event_input_names TEXT;
-- A run-ended start's checkout hand-off (branch, commit, source run), kept beside the
-- intent for the same reason.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS checkout_from TEXT;

-- The item a source plugin's binding mapped from its event; null means the receipt's
-- item_key, if any. One receipt can start several bindings, not all on an item.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS item_key TEXT;

-- A binding refused for its pack's forge needs: the typed reasons and remedies, beside
-- preparation_error, which keeps only the failed boundary.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS forge_refusal TEXT;

-- The process preparing a binding (host, pid and instance, JSON), written when it claims the
-- preparation. Only with it can a reader prove a preparer that died is gone; null (an older
-- binary's claim) leaves the preparer unknown.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS preparation_process TEXT;

-- Why a binding start was refused (JSON: a reason code, and a start limit's standing), written
-- by the write that refuses it, so a read names the reason without parsing preparation_error.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS refusal TEXT;

-- A binding's start limit (JSON) and the name of the limit it grants (#6109), beside the
-- intent for the same reason as event_input_names. On each start request, the limit it
-- counted under and the limit it granted, each JSON with the window it was counted in:
-- the count is derived from these rows, so no counter has to agree with them.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS start_limit TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS grants_limit TEXT;
-- A fire's own choices for its starts (`trigger fire --config`, `--model`), kept beside
-- `intent` because an older binary parses that column strictly.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS start_overrides TEXT;
-- The pull request a `checkout: pr-head` binding starts on, kept beside `intent` for the
-- same reason.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS checkout_pr TEXT;
-- When an operator withdrew a start that nobody had prepared, or that was refused and stopped no
-- item (`start withdraw`). Its preparation_status is 'complete' then, the one status no binary
-- claims, refuses or retries; a refused one keeps its refusal and preparation_error.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_at TIMESTAMP WITH TIME ZONE;
-- Who withdrew it, as an ask's closed_* columns say who closed it. withdrawn_via is NULL on a
-- start an older binary withdrew, which recorded nobody.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_via TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_by_declared TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_by_user_id TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_by_proof TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_from_run_id TEXT;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS withdrawn_from_node_path TEXT;
-- When later work replaced a refused start, and the id of that work: a run on its item, or a later
-- start of its timer or of the same restart (a start's id is its run's id). Its preparation_status
-- is 'complete' then, as a withdrawn one's is, and it keeps its refusal and preparation_error. No
-- foreign key: the end outlives the run.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS replaced_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS replaced_by UUID;
-- The start's id, given when it is recorded and kept as its request's and its run's, also when it
-- is prepared again. NULL on a binding that matched nothing, and on a start an older binary
-- recorded until a drain sends its queued request back to preparation, which stores that id.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS start_id UUID;
-- The project the start is in, so placing it needs no folder. No foreign key: a start outlives
-- its project's registration. NULL when its folder gave none, and on an older binary's start.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS codebase_id UUID;
-- How many preparations of a waiting start failed, and before when no next one begins; both NULL
-- when none failed. Read only while the start is owed. An older binary ignores them: it may prepare
-- the start before its time, or refuse it at its first failure.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS preparation_attempts INTEGER;
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS preparation_retry_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE remote_agent_resource_start_requests ADD COLUMN IF NOT EXISTS start_limit TEXT;
ALTER TABLE remote_agent_resource_start_requests ADD COLUMN IF NOT EXISTS grants_limit TEXT;

-- The durable thing runs are about: a key within a project, and when it was first named.
-- No status, stage or config; where an item stands is derived from its runs. project_key
-- is the engine's project identity, the one remote_agent_state_revisions scopes by.
CREATE TABLE IF NOT EXISTS remote_agent_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_key TEXT NOT NULL,
  key TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  UNIQUE(project_key, key)
);
-- What an item is called, for a reader: set by whoever knows it and replaced when set
-- again. NULL until something names it; the engine never derives it from the key.
ALTER TABLE remote_agent_items ADD COLUMN IF NOT EXISTS title TEXT;
-- A receipt records the key a start named, before any item exists. Preparation resolves
-- the project, writes the item and points the start request at it; the run takes the
-- request's item at admission.
ALTER TABLE remote_agent_start_receipts ADD COLUMN IF NOT EXISTS item_key TEXT;
-- The refused receipt this one retries (`archon start retry`): its refusal is replaced on
-- the causing run's stop and leaves the refused-start listing. NULL for every other receipt.
ALTER TABLE remote_agent_start_receipts ADD COLUMN IF NOT EXISTS retries_receipt_id UUID;
-- The file `archon trigger fire --binding` fired and its fix, as JSON {file, fix}, so a
-- refusal of the receipt's binding names that file whichever process drains it. Written once
-- with the receipt, so a replayed delivery keeps its first file. NULL for every other receipt.
ALTER TABLE remote_agent_start_receipts ADD COLUMN IF NOT EXISTS fired_source TEXT;
-- TRUE when the start's caller was answered before it settled (it waits, or it did not read)
-- and has not been shown a refusal since, so attention lists a later refusal of a hand
-- start that names no item. NULL for every other receipt, and for those an older binary wrote.
ALTER TABLE remote_agent_start_receipts ADD COLUMN IF NOT EXISTS answer_owed BOOLEAN;
ALTER TABLE remote_agent_resource_start_requests
  ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES remote_agent_items(id);
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES remote_agent_items(id);
-- The newest top-level run deleted from the item, by its start and its id (the tie-break the
-- item's run order uses): a deleted run moved the item on, so a stop from before it stays
-- closed though the run is gone.
ALTER TABLE remote_agent_items ADD COLUMN IF NOT EXISTS moved_on_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE remote_agent_items ADD COLUMN IF NOT EXISTS moved_on_tie UUID;

-- The outcome a run completed with (#5660), from its workflow's returns.outcome: an enum
-- value as it is, a boolean as 'succeeded' or 'failed'. Written only by the write that
-- completes the run, so it is never set on a run that has not ended. The older outcome
-- column keeps its constraint and meaning; it cannot hold an enum value.
ALTER TABLE remote_agent_workflow_runs ADD COLUMN IF NOT EXISTS completed_outcome TEXT;

-- When run-file retention removed an ended run's frozen workflow source, artifacts and
-- log (#6527). Written once, when the retention pass claims the run; NULL means the files
-- were never retired. The row and its events stay. Declared as TEXT on SQLite.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS files_retired_at TIMESTAMP WITH TIME ZONE;

-- When the process executing the run last said it was there (#8741): it writes this as it
-- begins and once a minute until it stops, whatever step runs. It is only shown, so that
-- another machine on this database can say how long ago it was seen. Nothing ends a run or
-- allows a second start on it. NULL until a build that writes it executes the run. Declared
-- as TEXT on SQLite.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS owner_seen_at TIMESTAMP WITH TIME ZONE;

-- The end of the run that the item tracker, and push notices, are finished with: each holds the
-- completed_at of that end, so a run that resumed and ended again is not finished with, whichever
-- binary wrote it. Only a mark derived from the attention_notice_sent ledger, which stays the
-- record of what was told; NULL costs one more look at it. Declared as TEXT on SQLite.
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS tracker_settled_end TIMESTAMP WITH TIME ZONE;
ALTER TABLE remote_agent_workflow_runs
  ADD COLUMN IF NOT EXISTS push_settled_end TIMESTAMP WITH TIME ZONE;

-- Rulings on an item: decisions an operator recorded about it, with no question asked.
-- Append-only facts, like the item itself: a row is a ruling (text set) or the withdrawal
-- of one (withdraws set), never updated, and no column records where the item stands.
-- The engine stores the text and never reads it. id is TEXT so a lookup by a malformed
-- id finds nothing instead of failing a UUID cast; UNIQUE(withdraws) refuses a second
-- withdrawal. from_run_id has no foreign key, so run cleanup keeps the ruling.
CREATE TABLE IF NOT EXISTS remote_agent_item_rulings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  -- Recording order. Timestamps tie within a millisecond and `id` is random, so rulings
  -- are ordered by this database-assigned sequence.
  seq BIGSERIAL NOT NULL UNIQUE,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  withdraws TEXT UNIQUE REFERENCES remote_agent_item_rulings(id),
  text TEXT,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  CHECK ((withdraws IS NULL) = (text IS NOT NULL))
);

-- Ends of an item: an operator's statement that nothing more will happen on it. Append-only,
-- like rulings: no row is updated or deleted, and nothing writes one by itself. from_run_id
-- has no foreign key, so run cleanup keeps the end.
CREATE TABLE IF NOT EXISTS remote_agent_item_ends (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  -- Recording order; timestamps tie within a millisecond and `id` is random.
  seq BIGSERIAL NOT NULL UNIQUE,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  reason TEXT NOT NULL,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- The runs an end saw on its item and below its runs, copied in the transaction that records
-- it, each with its execution_claim, the run's metadata claim that every resume writes fresh.
-- The end holds while every run in the item's tree is one it saw, unresumed since, and none is live: a run created or resumed later, even by a
-- transaction that overlapped the end's, opens the item while that run exists. The rule reads
-- only the runs that exist, so deleting a run changes nothing stored: deleting runs the end
-- saw leaves it holding, and deleting the run that opened the item makes it hold again.
-- run_id has no foreign key, so run cleanup keeps the row.
CREATE TABLE IF NOT EXISTS remote_agent_item_end_runs (
  end_id TEXT NOT NULL REFERENCES remote_agent_item_ends(id),
  run_id TEXT NOT NULL,
  execution_claim TEXT,
  PRIMARY KEY (end_id, run_id)
);

-- The runs a refused start saw on the items with its key when it was refused, and below their
-- steps, runs that observe the item included, copied in the write that records the refusal, as an
-- end's are: a run of the refused workflow that it did not see stands in for it (`standInFor`).
-- The marker
-- runs_seen_recorded says a binary that copies them wrote the refusal, since an empty copy is
-- valid; one on no item sees none and is marked too. NULL means an older binary recorded the
-- refusal; it is read by that binary's rule: a step started on the item after the refusal row was
-- written, or, on no item, any later start of its binding. run_id has no foreign key, so run
-- cleanup keeps the row.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS runs_seen_recorded BOOLEAN;
-- The highest seq of remote_agent_item_ends on the items with a refused start's key when it was
-- refused, 0 for none: only an end recorded after it takes the start off attention. NULL means an
-- older binary recorded the refusal, and any later work on the item answers it, as that binary did.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS item_ends_seen BIGINT;
-- When the start was refused. updated_at says so only until the refusal is withdrawn or replaced,
-- and what stopped around a time lists those too. NULL on a start that was not refused, and on one
-- an older binary refused, which is then placed by updated_at while it is still 'rejected'.
ALTER TABLE remote_agent_start_receipt_bindings ADD COLUMN IF NOT EXISTS refused_at TIMESTAMP WITH TIME ZONE;
-- The runs a refused start saw on its items, copied in the transaction that records the refusal.
CREATE TABLE IF NOT EXISTS remote_agent_refused_start_runs (
  receipt_id UUID NOT NULL,
  binding_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  execution_claim TEXT,
  PRIMARY KEY (receipt_id, binding_id, run_id),
  FOREIGN KEY (receipt_id, binding_id)
    REFERENCES remote_agent_start_receipt_bindings(receipt_id, binding_id) ON DELETE CASCADE
);

-- Start grants: an operator's grant of one more start past the start limit that refused a
-- start (`archon start retry --grant`), written in the transaction that records the retry.
-- The primary key makes one grant per refusal: refusal_receipt_id is the first receipt of
-- the retry chain (retries_receipt_id), so a refusal retried and refused again is the same
-- refusal. retry_receipt_id is the one start that may use it, under limit_name; admission
-- sets request_id, in the transaction that writes that start's request, when the limit is
-- used up and the grant lets the start through, and a request sent back to preparation
-- clears it. An unused grant moves to the next granted retry of the same refusal. The act
-- columns are a ruling's: who granted. from_run_id has no foreign key, so run cleanup keeps
-- the grant.
CREATE TABLE IF NOT EXISTS remote_agent_start_grants (
  refusal_receipt_id UUID NOT NULL,
  binding_id TEXT NOT NULL,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  retry_receipt_id UUID NOT NULL,
  limit_name TEXT NOT NULL,
  request_id UUID UNIQUE,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  PRIMARY KEY (refusal_receipt_id, binding_id),
  UNIQUE (retry_receipt_id, binding_id),
  FOREIGN KEY (retry_receipt_id, binding_id)
    REFERENCES remote_agent_start_receipt_bindings(receipt_id, binding_id) ON DELETE CASCADE
);

-- The content of a message a binding refused, so `archon start retry` can start it once the
-- binding is right. receipt_id is the message's first receipt. headers is a JSON object of the
-- request headers its source plugin named, never a signature. The row is removed when every
-- binding that refused the message recorded its start or had it withdrawn; the receipt stays, so a
-- repeated delivery is still recognised.
CREATE TABLE IF NOT EXISTS remote_agent_kept_messages (
  receipt_id UUID PRIMARY KEY REFERENCES remote_agent_start_receipts(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  headers TEXT NOT NULL,
  kept_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- The merge of an item's change, as the forge reported it to the caller that recorded it.
-- An append-only fact beside the item, like a ruling: the primary key on item_id makes it
-- recorded once, so a second report keeps the first; one of the item's current change is also
-- noted in remote_agent_item_changes.merged_change. change is the forge's identity of
-- the merged change (a pull request URL), stored and never parsed. from_run_id has no
-- foreign key, so run cleanup keeps the fact.
CREATE TABLE IF NOT EXISTS remote_agent_item_merges (
  item_id UUID PRIMARY KEY REFERENCES remote_agent_items(id),
  change TEXT NOT NULL,
  merge_commit TEXT,
  merged_at TIMESTAMP WITH TIME ZONE NOT NULL,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- The branch an item's change lands on (`archon workflow landing`): a fresh run on the item,
-- or on an item `part_of` it, is cut from it and proposes against it. One row per item;
-- recording again replaces the row, and a run already started keeps the base it recorded.
-- from_run_id has no foreign key, so run cleanup keeps the fact.
CREATE TABLE IF NOT EXISTS remote_agent_item_landings (
  item_id UUID PRIMARY KEY REFERENCES remote_agent_items(id),
  branch TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  recorded_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

-- The run config an item carries (`archon workflow config`, or a start that names one): a
-- fresh start on the item that names no config runs on it, and a run keeps the config it
-- started with. run_config is sealed as a run's metadata.run_config is. One row per item;
-- recording again replaces the row. from_run_id has no foreign key, so run cleanup keeps
-- the fact.
-- Before this table an item's config was the one its latest run started with. The upgrade
-- copies that config in once: the statement before the table notes whether it is new, in
-- this schema transaction, and the INSERT after it copies only then, so a later apply never
-- changes an item's config by itself. A lost table (archon.lost_tables, above) is not new: the
-- config an item had may differ from its latest run's.
SELECT set_config('archon.item_run_configs_new',
  CASE WHEN to_regclass('remote_agent_item_run_configs') IS NULL
         AND 'remote_agent_item_run_configs' <> ALL (
           string_to_array(COALESCE(current_setting('archon.lost_tables', true), ''), ','))
       THEN 'on' ELSE 'off' END, true);
-- The run config an item carries: a fresh start on it that names no config runs on this one.
CREATE TABLE IF NOT EXISTS remote_agent_item_run_configs (
  item_id UUID PRIMARY KEY REFERENCES remote_agent_items(id),
  run_config JSONB NOT NULL,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
INSERT INTO remote_agent_item_run_configs (item_id, run_config, via, created_at)
SELECT latest.item_id, latest.metadata->'run_config', 'upgrade', latest.started_at
  FROM (SELECT DISTINCT ON (r.item_id) r.item_id, r.metadata, r.started_at
          FROM remote_agent_workflow_runs r
         WHERE r.item_id IS NOT NULL
         ORDER BY r.item_id, r.started_at DESC, r.id DESC) latest
 WHERE current_setting('archon.item_run_configs_new', true) = 'on'
   AND latest.metadata->'run_config' IS NOT NULL;

-- An item's change (`archon item change-record`, or an applied `archon forge pr.create` on a run
-- with the item): the forge's identity of the change proposed for it, such as a pull request
-- URL. A run's end reads the forge through it and records a merge it reports, and the reads of
-- runs and items show it as the item's pull request. One row per item; recording again
-- replaces the row. from_run_id has no foreign key, so run cleanup keeps the fact.
CREATE TABLE IF NOT EXISTS remote_agent_item_changes (
  item_id UUID PRIMARY KEY REFERENCES remote_agent_items(id),
  change TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  recorded_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);
-- The forge's number for the change, and the change it belongs to. NULL when none was given
-- and on rows written before the columns existed. The number counts only while number_of equals
-- change: an older binary replaces change and leaves both columns as they were.
ALTER TABLE remote_agent_item_changes ADD COLUMN IF NOT EXISTS number INTEGER;
ALTER TABLE remote_agent_item_changes ADD COLUMN IF NOT EXISTS number_of TEXT;
-- The change a merge was last reported of while it was the item's change. It counts only while it
-- equals change, as number_of does. remote_agent_item_merges keeps the item's first merge, so
-- this is what says that a later pull request on the item merged.
ALTER TABLE remote_agent_item_changes ADD COLUMN IF NOT EXISTS merged_change TEXT;

-- An item's priority (`archon workflow priority`): the row existing means the item has its
-- own priority. An item `part_of` one with priority has it too. A queued start of an item
-- with priority goes ahead of ordinary ones on its resource and host; queue_position on the
-- start requests is unchanged, so an older binary still admits in its own order.
CREATE TABLE IF NOT EXISTS remote_agent_item_priorities (
  item_id UUID PRIMARY KEY REFERENCES remote_agent_items(id)
);

-- A hold on one project or one item (`archon hold set --project|--item`): no new run starts in
-- it, nor on an item `part_of` a held item, unless an allow excepts the hold. The install hold
-- stays in remote_agent_install_hold, so an older binary still honours it; an older binary does
-- not read these rows. One hold per project and per item.
CREATE TABLE IF NOT EXISTS remote_agent_holds (
  id UUID PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'item')),
  project_key TEXT NOT NULL,
  item_id UUID REFERENCES remote_agent_items(id),
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  reason TEXT,
  CHECK ((scope = 'item') = (item_id IS NOT NULL))
);

-- A condition (`archon hold set --item --until-item|--until-pull-request`): the item, and the items
-- `part_of` it, start nothing until what the row names is so. kind says what it waits for
-- ('item_landed': the item awaited_item_id has landed; 'pull_request_merged': the pull request at
-- the URL pull_request has merged); a kind an engine does not know keeps the item held, so kind has no
-- CHECK. No answer is stored: each read judges it, and the next host pass deletes a row it finds
-- met. Kept apart from remote_agent_holds, so an item can have that hold and several conditions.
-- An older binary does not read these rows and starts the item.
CREATE TABLE IF NOT EXISTS remote_agent_until_holds (
  id UUID PRIMARY KEY,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  kind TEXT NOT NULL,
  awaited_item_id UUID REFERENCES remote_agent_items(id),
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  reason TEXT
);
ALTER TABLE remote_agent_until_holds ADD COLUMN IF NOT EXISTS pull_request TEXT;

-- What the forge last said of each pull request Archon reads without a run: one a condition names,
-- the recorded change of an item another one waits for, or the recorded change of an item with no
-- merge on record and no live step. pull_request is the URL as awaited, url the
-- forge's own. state ('open', 'closed', 'merged') is its last answer, null before the first; a
-- failed read changes only failure_kind, failure and failures, the failures in a row. asks_since is
-- set once those need a person. A reader takes a read by moving next_read_at. The row goes when
-- there is no such reason to read the pull request any more.
CREATE TABLE IF NOT EXISTS remote_agent_pull_request_reads (
  pull_request TEXT PRIMARY KEY,
  url TEXT,
  state TEXT,
  failure_kind TEXT,
  failure TEXT,
  failures INTEGER NOT NULL DEFAULT 0,
  asks_since TIMESTAMP WITH TIME ZONE,
  read_at TIMESTAMP WITH TIME ZONE,
  next_read_at TIMESTAMP WITH TIME ZONE NOT NULL
);

-- An allow (`archon hold allow --project|--item`): an exception to one broader hold for this
-- project or item. It names the hold it excepts and ends with it: a scoped hold by id (the
-- cascade), the install hold by the set_at of the hold it excepted, so an install hold set
-- again is a different hold that the allow does not except.
CREATE TABLE IF NOT EXISTS remote_agent_hold_allows (
  id UUID PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'item')),
  project_key TEXT NOT NULL,
  item_id UUID REFERENCES remote_agent_items(id),
  excepts_hold_id UUID REFERENCES remote_agent_holds(id) ON DELETE CASCADE,
  excepts_install_at TIMESTAMP WITH TIME ZONE,
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  reason TEXT,
  CHECK ((scope = 'item') = (item_id IS NOT NULL)),
  CHECK ((excepts_hold_id IS NULL) <> (excepts_install_at IS NULL))
);
-- The set_id of the install hold an allow excepts. An allow that has one matches by it; one an
-- older binary wrote, or one against an install hold an older binary set, matches by
-- excepts_install_at.
ALTER TABLE remote_agent_hold_allows ADD COLUMN IF NOT EXISTS excepts_install_set_id TEXT;

-- The engine's hold on one run that ended without its host process trees confirmed gone: its
-- commands may still write its checkout, so admission keeps the run's resource slots and
-- checkout occupied until an operator withdraws the hold (`archon hold withdraw --run`). An
-- older binary does not read these rows: it releases the run's slots as it ends.
CREATE TABLE IF NOT EXISTS remote_agent_run_holds (
  run_id UUID PRIMARY KEY REFERENCES remote_agent_workflow_runs(id) ON DELETE CASCADE,
  set_id TEXT NOT NULL,
  set_by TEXT NOT NULL,
  set_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  reason TEXT NOT NULL
);

-- One row per item tracker destination ('tracker:<project>'). The row exists once the
-- destination's activation baseline is committed, so a later activation does not baseline
-- again. The pass_owner_* columns name the process running the destination's pass, NULL
-- when none: one pass writes at a time across processes. pass_requested is 1 when a
-- process found the pass held and asked the holder for one more. What the tracker showed
-- stays in its attention_notice_sent ledger, not here.
CREATE TABLE IF NOT EXISTS remote_agent_item_tracker_destinations (
  destination TEXT PRIMARY KEY,
  activated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  pass_owner_host TEXT,
  pass_owner_pid INTEGER,
  pass_owner_instance TEXT,
  pass_started_at TIMESTAMP WITH TIME ZONE,
  pass_requested INTEGER NOT NULL DEFAULT 0
);

-- Links between items: accepted, directed relations, read from from_item_id to to_item_id.
-- One row per link. The link and who recorded it are written at insert and never change;
-- ending a link writes the ended_* columns once, so the original fact and who ended it and
-- when stay readable. Rows are never deleted. While active, the same (from, to, kind) is
-- stored once (idx_item_links_active). The schema lets a link join items of two projects.
-- The engine stores and reports links; only an active part_of carries meaning, the landing
-- branch of the item it points at (remote_agent_item_landings). id is TEXT, as for
-- rulings; from_run_id and ended_from_run_id have no foreign key.
CREATE TABLE IF NOT EXISTS remote_agent_item_links (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  -- Recording order; timestamps tie within a millisecond and `id` is random.
  seq BIGSERIAL NOT NULL UNIQUE,
  from_item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  to_item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  kind TEXT NOT NULL,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  via TEXT NOT NULL,
  from_run_id TEXT,
  from_node_path TEXT,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMP WITH TIME ZONE,
  ended_by_declared TEXT,
  ended_by_user_id TEXT,
  ended_by_proof TEXT,
  ended_via TEXT,
  ended_from_run_id TEXT,
  ended_from_node_path TEXT,
  CHECK (from_item_id <> to_item_id),
  CHECK ((ended_at IS NULL) = (ended_via IS NULL))
);

-- Asks: decisions a completed run left for an operator on its item (returns.asks). A row
-- opens in the write that completes the run and closes once: answered, withdrawn, or
-- replaced when a later completed run of the same workflow on the same item leaves its
-- own set. run_id is the run that left it and names the set; like from_run_id on a
-- ruling it has no foreign key, so run cleanup keeps the record. `ask` is the JSON the
-- run left, read tolerantly because more than one binary reads it.
-- closed_as is checked in code, not by a constraint: a later binary may close an ask in a
-- way this one does not know, and a reader treats that row as unreadable, not as open.
CREATE TABLE IF NOT EXISTS remote_agent_item_asks (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  run_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  position INTEGER NOT NULL,
  ask JSONB NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  closed_as TEXT,
  answer JSONB,
  closed_at TIMESTAMP WITH TIME ZONE,
  closed_via TEXT,
  closed_by_declared TEXT,
  closed_by_user_id TEXT,
  closed_by_proof TEXT,
  closed_from_run_id TEXT,
  closed_from_node_path TEXT,
  replaced_by_run_id TEXT
);

-- Claims (#7839): an operator's lease on an attention item, so two operators never work or
-- answer the same one. One row per claimed ref, as the queue hands refs out (an ask's, or a
-- paused run's pause). Held while lease_ends_at is after now: nothing sweeps or marks a row,
-- and a later claim write prunes lapsed ones. by_declared or by_user_id names the holder as
-- an ask's close names its answerer; both NULL is the install operator. No foreign key: a
-- ref names an ask or one pause of a run, and a claim on one that closed is simply moot.
CREATE TABLE IF NOT EXISTS remote_agent_attention_claims (
  ref TEXT PRIMARY KEY,
  by_declared TEXT,
  by_user_id TEXT,
  by_proof TEXT,
  lease_ends_at TIMESTAMP WITH TIME ZONE NOT NULL
);

-- Attention observers (#7902): one row per host, naming the process that observes the kinds
-- of attention no write opens (an owner gone, no_waker, unread trigger files). Held while
-- lease_ends_at is after now, as a claim is: a lapsed lease is taken over, the holder renews.
-- observed is a digest of the holder's last observation; when it changes, the same
-- transaction advances the attention sequence. No attention reader reads this table, so no
-- trigger counts it.
CREATE TABLE IF NOT EXISTS remote_agent_attention_observers (
  host_id TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  lease_ends_at TIMESTAMP WITH TIME ZONE NOT NULL,
  observed TEXT
);

-- Attention rules (#9108): one row per trigger file with `attention`, by its sourceInstanceId.
-- entries is a JSON array of the open attention entries the rule knows, each with whether a start
-- is still owed for it. Every write names the revision it read, and a start is recorded in the
-- transaction that writes it here, so two processes that see one change record one start. since is
-- the file's change time at the rule's last look. No attention reader reads this table, so no
-- trigger counts it: counted, a rule would wake itself.
CREATE TABLE IF NOT EXISTS remote_agent_attention_rules (
  source_instance_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  since TIMESTAMP WITH TIME ZONE NOT NULL,
  entries TEXT NOT NULL,
  last_receipt_id TEXT,
  last_started_at TIMESTAMP WITH TIME ZONE
);

-- Start-limit resets (#6109): a run completed on an item that has a start limit or a grant,
-- recorded under the admission lock in the write that completes it. A limit whose resetOn
-- names the workflow counts only the starts after it: requests with a queue_position above
-- after_position, and those in queued_ids (a JSON array), which were still waiting at the
-- reset and run after it. Event order, not time, so a reset in the same second as a start is
-- exact. Kept apart from the run row, which run cleanup deletes. Rows are only inserted.
CREATE TABLE IF NOT EXISTS remote_agent_start_limit_resets (
  id BIGSERIAL PRIMARY KEY,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  workflow_name TEXT NOT NULL,
  reset_at TIMESTAMP WITH TIME ZONE NOT NULL,
  after_position BIGINT NOT NULL,
  queued_ids TEXT NOT NULL
);
-- A recreated request table numbers from 1 again, and a start at or below after_position would
-- not count against its limit. Continue after the highest reset; a complete store is already there.
-- Ask the column for its sequence: after a partial restore that kept the old one, BIGSERIAL
-- gave the new table a sequence of another name.
SELECT setval(own.seq, reset.position)
  FROM (SELECT MAX(after_position) AS position FROM remote_agent_start_limit_resets) reset,
       (SELECT pg_get_serial_sequence('remote_agent_resource_start_requests', 'queue_position')
                 ::regclass AS seq) own
 WHERE reset.position > COALESCE(pg_sequence_last_value(own.seq), 0);

-- Waits: what a completed run said its item now waits for outside Archon (returns.waits).
-- A row opens in the write that completes the run and closes once: met by an accepted
-- event (met_by_* name the receipt binding it started, written in the same transaction),
-- replaced by a later completed run of the same workflow on the same item, or withdrawn.
-- The waits one run left are a set and close together. Nothing fires at deadline_at: an
-- open wait past it is listed as overdue. run_id has no foreign key, like an ask's.
-- closed_as is checked in code, not by a constraint, as on an ask.
CREATE TABLE IF NOT EXISTS remote_agent_item_waits (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  item_id UUID NOT NULL REFERENCES remote_agent_items(id),
  run_id TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  position INTEGER NOT NULL,
  event TEXT NOT NULL,
  about TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  deadline_at TIMESTAMP WITH TIME ZONE NOT NULL,
  closed_as TEXT,
  closed_at TIMESTAMP WITH TIME ZONE,
  met_by_receipt_id TEXT,
  met_by_binding_id TEXT,
  replaced_by_run_id TEXT
);
-- The issue or pull request a wait names (kind 'pr' or 'issue', and its number), so a
-- binding that maps no item finds it by the event's subject. NULL when the wait names
-- none, as a check wait does, and on rows written before the columns existed.
ALTER TABLE remote_agent_item_waits ADD COLUMN IF NOT EXISTS subject_kind TEXT;
ALTER TABLE remote_agent_item_waits ADD COLUMN IF NOT EXISTS subject_number INTEGER;
-- The form of `about`: 'commit', the exact value an event carries (a commit id, which the
-- name keeps though a wake may compare another field), or 'branch', when `about` is a
-- branch name met the first time the branch settles green. Rows written before the column
-- read as 'commit', as they always meant. A branch wait, which names no subject, is stored
-- with subject_kind 'branch': an older binary ignores about_kind and compares `about` as
-- text, but every match it makes requires subject_kind NULL, 'pr' or 'issue', so it never
-- meets a branch wait, and it reads the unknown kind as no subject.
ALTER TABLE remote_agent_item_waits ADD COLUMN IF NOT EXISTS about_kind TEXT NOT NULL DEFAULT 'commit';
-- The commit a branch wait counts from: green there or at a newer commit meets it. NULL when
-- only a green head does, as for a wait that names none and rows written before the column. An
-- older binary ignores the column and waits for a green head, which is later, never wrong.
ALTER TABLE remote_agent_item_waits ADD COLUMN IF NOT EXISTS since_commit TEXT;
-- Why the wait cannot end at the moment, as the event sources last read it. NULL when it can,
-- when no source has read it yet, and on rows written before the column. It means something only
-- while the wait is open.
ALTER TABLE remote_agent_item_waits ADD COLUMN IF NOT EXISTS cannot_end_reason TEXT;

-- Bells: what a verified delivery says may have changed, for the source's observer, in
-- whichever process it runs, to read now. One row per thing; ringing it again gives it a new
-- ring_id. `name` is the commit, branch, pull request number or label, or '' for a
-- repository's opened issues. A hint, not a record: rows are deleted minutes after they are
-- rung, and the source's poll covers a bell nobody heard.
CREATE TABLE IF NOT EXISTS remote_agent_source_bells (
  source_instance_id TEXT NOT NULL,
  repo_host TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  ring_id TEXT NOT NULL,
  rung_at TIMESTAMP WITH TIME ZONE NOT NULL,
  PRIMARY KEY (source_instance_id, repo_host, repo_path, kind, name)
);

-- The surface a state write outside a run came through (cli, api, ...). Nullable:
-- rows written before it existed came through the CLI.
ALTER TABLE remote_agent_state_revisions ADD COLUMN IF NOT EXISTS writer_via TEXT;
-- A run's lease on the document as of this revision; its liveness is read from the holder run.
ALTER TABLE remote_agent_state_revisions ADD COLUMN IF NOT EXISTS lease_run_id TEXT;
ALTER TABLE remote_agent_state_revisions ADD COLUMN IF NOT EXISTS lease_node_path TEXT;
ALTER TABLE remote_agent_state_revisions ADD COLUMN IF NOT EXISTS lease_taken_at TIMESTAMP WITH TIME ZONE;

-- The model a persisted node session ran on (#5711), or NULL when the node resolved
-- none. A `context: same` node does not continue a session from another model. Rows
-- written before the column existed read as NULL.
ALTER TABLE remote_agent_workflow_node_sessions ADD COLUMN IF NOT EXISTS model TEXT;

-- The turn a run's node session ended on when its node completed (#6471), so a later fork
-- leaves out turns added since. NULL when the provider reports no turns, for a loop's
-- session or export, and for a row written before the column existed.
ALTER TABLE remote_agent_workflow_run_node_sessions ADD COLUMN IF NOT EXISTS provider_turn_id TEXT;

-- How a recorded answerer's name was established, beside the name: 'token' when an operator
-- token named it, 'declared' when `--as` or the install operator did. NULL when the row does
-- not say: a row written before the column existed, or a user answerer, whom Archon resolved
-- itself. Beside the name rather than in it, so a binary that reads only the name is unaffected.
ALTER TABLE remote_agent_item_rulings ADD COLUMN IF NOT EXISTS by_proof TEXT;
ALTER TABLE remote_agent_item_ends ADD COLUMN IF NOT EXISTS by_proof TEXT;
ALTER TABLE remote_agent_item_links ADD COLUMN IF NOT EXISTS by_proof TEXT;
ALTER TABLE remote_agent_item_links ADD COLUMN IF NOT EXISTS ended_by_proof TEXT;
ALTER TABLE remote_agent_item_run_configs ADD COLUMN IF NOT EXISTS by_proof TEXT;
ALTER TABLE remote_agent_item_asks ADD COLUMN IF NOT EXISTS closed_by_proof TEXT;
ALTER TABLE remote_agent_attention_claims ADD COLUMN IF NOT EXISTS by_proof TEXT;

-- Chat turn credentials on the operator-token table; see its CREATE TABLE.
ALTER TABLE remote_agent_operator_tokens ADD COLUMN IF NOT EXISTS user_id UUID;
ALTER TABLE remote_agent_operator_tokens ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP WITH TIME ZONE;

-- ============================================================================
-- Indexes and column comments
-- ============================================================================
--
-- Every statement that names a COLUMN lives here, below every ADD COLUMN above.
-- This placement is structural, not stylistic.
--
-- `CREATE TABLE IF NOT EXISTS` is a no-op on a database that already has the
-- table, so a column declared only in a CREATE TABLE body does not exist while
-- that block runs on an upgrade — it appears later, when the additive ALTER
-- TABLE block runs. An index or COMMENT ON COLUMN written next to its
-- CREATE TABLE therefore succeeds on a fresh install and fails on an upgrade
-- with `ERROR 42703: column ... does not exist`. Because initSchema() applies
-- this file as one transaction and re-throws at fatal, that single statement
-- rolls back the entire apply and crash-loops every boot (#2508, #2443).
--
-- Keeping these statements below the additive block makes that failure
-- unrepresentable instead of something each author has to remember. Add new
-- indexes and column comments HERE, never beside the table body — and add new
-- `ALTER TABLE ... ADD COLUMN` statements ABOVE this section, not after it, so
-- this section stays last. (Both mistakes fail migration-statement-order.test.ts
-- rather than reaching a user's upgrade.)
--
-- Guarded by packages/core/src/db/migration-statement-order.test.ts and
-- exercised against real PostgreSQL upgrades by scripts/check-schema-upgrades.ts.

-- Start-limit resets: the latest reset of a workflow on an item
CREATE INDEX IF NOT EXISTS idx_start_limit_resets_item
  ON remote_agent_start_limit_resets(item_id, workflow_name);

-- Item rulings
CREATE INDEX IF NOT EXISTS idx_item_rulings_item_id
  ON remote_agent_item_rulings(item_id);
CREATE INDEX IF NOT EXISTS idx_item_ends_item_id
  ON remote_agent_item_ends(item_id);

-- Item links
-- One hold per project and per item (`remote_agent_holds`).
CREATE UNIQUE INDEX IF NOT EXISTS idx_holds_project
  ON remote_agent_holds(project_key) WHERE scope = 'project';
CREATE UNIQUE INDEX IF NOT EXISTS idx_holds_item
  ON remote_agent_holds(item_id) WHERE scope = 'item';
-- One condition per item and awaited item.
CREATE UNIQUE INDEX IF NOT EXISTS idx_until_holds_awaited
  ON remote_agent_until_holds(item_id, awaited_item_id) WHERE awaited_item_id IS NOT NULL;
-- One condition per item and awaited pull request.
CREATE UNIQUE INDEX IF NOT EXISTS idx_until_holds_pull_request
  ON remote_agent_until_holds(item_id, pull_request) WHERE pull_request IS NOT NULL;
-- The items a pull request is the recorded change of.
CREATE INDEX IF NOT EXISTS idx_item_changes_change
  ON remote_agent_item_changes(change);
-- One credential default per vendor for the install, and per vendor and project
-- (`remote_agent_credential_defaults`).
CREATE UNIQUE INDEX IF NOT EXISTS idx_credential_defaults_install
  ON remote_agent_credential_defaults(vendor) WHERE project_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_credential_defaults_project
  ON remote_agent_credential_defaults(vendor, project_key) WHERE project_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_item_links_active
  ON remote_agent_item_links(from_item_id, to_item_id, kind) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_item_links_from_item_id
  ON remote_agent_item_links(from_item_id);
CREATE INDEX IF NOT EXISTS idx_item_links_to_item_id
  ON remote_agent_item_links(to_item_id);
-- An item's active links from the other side: with `idx_item_links_active`, which leads with
-- `from_item_id`, an item's active links are read without its ended link history.
CREATE INDEX IF NOT EXISTS idx_item_links_active_to
  ON remote_agent_item_links(to_item_id)
  WHERE ended_at IS NULL;
-- Item asks
CREATE INDEX IF NOT EXISTS idx_item_asks_open
  ON remote_agent_item_asks(item_id, workflow_name) WHERE closed_as IS NULL;
CREATE INDEX IF NOT EXISTS idx_item_asks_run_id
  ON remote_agent_item_asks(run_id);
-- Item waits
CREATE INDEX IF NOT EXISTS idx_item_waits_open
  ON remote_agent_item_waits(workflow_name, event, about) WHERE closed_as IS NULL;
CREATE INDEX IF NOT EXISTS idx_item_waits_run_id
  ON remote_agent_item_waits(run_id);
-- One item's open waits (the item read); the index above leads with the workflow.
CREATE INDEX IF NOT EXISTS idx_item_waits_open_item
  ON remote_agent_item_waits(item_id) WHERE closed_as IS NULL;

-- Codebase env vars
CREATE INDEX IF NOT EXISTS idx_codebase_env_vars_codebase_id
  ON remote_agent_codebase_env_vars(codebase_id);

-- User identities
CREATE INDEX IF NOT EXISTS idx_user_identities_user_id
  ON remote_agent_user_identities(user_id);

-- Better Auth core models (generated by auth@1.6.30)
CREATE INDEX IF NOT EXISTS "remote_agent_auth_session_userId_idx"
  ON remote_agent_auth_session("userId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_account_userId_idx"
  ON remote_agent_auth_account("userId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_verification_identifier_idx"
  ON remote_agent_auth_verification("identifier");

-- Better Auth JWT and OAuth-provider models (generated by better-auth@1.7.30)
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_client_userId_idx"
  ON remote_agent_auth_oauth_client("userId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_client_resource_clientId_idx"
  ON remote_agent_auth_oauth_client_resource("clientId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_client_resource_resourceId_idx"
  ON remote_agent_auth_oauth_client_resource("resourceId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_refresh_token_clientId_idx"
  ON remote_agent_auth_oauth_refresh_token("clientId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_refresh_token_sessionId_idx"
  ON remote_agent_auth_oauth_refresh_token("sessionId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_refresh_token_userId_idx"
  ON remote_agent_auth_oauth_refresh_token("userId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_refresh_token_authorizationCodeId_idx"
  ON remote_agent_auth_oauth_refresh_token("authorizationCodeId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_access_token_clientId_idx"
  ON remote_agent_auth_oauth_access_token("clientId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_access_token_sessionId_idx"
  ON remote_agent_auth_oauth_access_token("sessionId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_access_token_userId_idx"
  ON remote_agent_auth_oauth_access_token("userId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_access_token_authorizationCodeId_idx"
  ON remote_agent_auth_oauth_access_token("authorizationCodeId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_access_token_refreshId_idx"
  ON remote_agent_auth_oauth_access_token("refreshId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_consent_clientId_idx"
  ON remote_agent_auth_oauth_consent("clientId");
CREATE INDEX IF NOT EXISTS "remote_agent_auth_oauth_consent_userId_idx"
  ON remote_agent_auth_oauth_consent("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "remote_agent_auth_oauth_client_resource_clientId__5007fd85_uidx"
  ON remote_agent_auth_oauth_client_resource("clientId", "resourceId");

-- Conversations
CREATE INDEX IF NOT EXISTS idx_remote_agent_conversations_codebase
  ON remote_agent_conversations(codebase_id);
CREATE INDEX IF NOT EXISTS idx_conversations_hidden
  ON remote_agent_conversations(hidden);
CREATE INDEX IF NOT EXISTS idx_conversations_codebase
  ON remote_agent_conversations(codebase_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_isolation_env_id
  ON remote_agent_conversations(isolation_env_id);
CREATE INDEX IF NOT EXISTS idx_conversations_user_id
  ON remote_agent_conversations(user_id) WHERE user_id IS NOT NULL;

COMMENT ON COLUMN remote_agent_conversations.isolation_env_id IS
  'UUID reference to isolation_environments table (the only isolation reference)';

-- Sessions
CREATE INDEX IF NOT EXISTS idx_remote_agent_sessions_conversation
  ON remote_agent_sessions(conversation_id, active);
CREATE INDEX IF NOT EXISTS idx_remote_agent_sessions_codebase
  ON remote_agent_sessions(codebase_id);
CREATE INDEX IF NOT EXISTS idx_sessions_parent
  ON remote_agent_sessions(parent_session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_conversation_started
  ON remote_agent_sessions(conversation_id, started_at DESC);

COMMENT ON COLUMN remote_agent_sessions.parent_session_id IS
  'Links to the previous session in this conversation (for audit trail)';
COMMENT ON COLUMN remote_agent_sessions.transition_reason IS
  'Why this session was created: plan-to-execute, isolation-changed, reset-requested, etc.';
COMMENT ON COLUMN remote_agent_sessions.ended_reason IS
  'Why this session was deactivated: reset-requested, cwd-changed, conversation-closed, etc.';

-- Isolation environments
-- Partial unique index: only active environments need uniqueness
CREATE UNIQUE INDEX IF NOT EXISTS unique_active_workflow
  ON remote_agent_isolation_environments (codebase_id, workflow_type, workflow_id)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_isolation_env_codebase
  ON remote_agent_isolation_environments(codebase_id);
CREATE INDEX IF NOT EXISTS idx_isolation_env_status
  ON remote_agent_isolation_environments(status);
CREATE INDEX IF NOT EXISTS idx_isolation_env_workflow
  ON remote_agent_isolation_environments(workflow_type, workflow_id);

COMMENT ON COLUMN remote_agent_isolation_environments.workflow_type IS
  'Type of work: issue, pr, review, thread, task';
COMMENT ON COLUMN remote_agent_isolation_environments.workflow_id IS
  'Identifier for the work (issue number, PR number, thread hash, etc.)';

-- Workflow runs
COMMENT ON COLUMN remote_agent_workflow_runs.conversation_id IS
  'Owning conversation. ON DELETE CASCADE erases the run rows on a hard conversation delete, silently dropping the live-run cleanup pin for its isolation environments (#2868); soft delete is the only supported path. A future hard-delete must resolve live runs first.';
CREATE INDEX IF NOT EXISTS idx_workflow_runs_conversation
  ON remote_agent_workflow_runs(conversation_id);
-- The dashboard lists one codebase's runs newest first, all of them or those in some statuses,
-- and counts them by status. The second index replaces the one on (codebase_id, status).
CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_started
  ON remote_agent_workflow_runs(codebase_id, started_at);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_status_started
  ON remote_agent_workflow_runs(codebase_id, status, started_at);
DROP INDEX IF EXISTS idx_workflow_runs_codebase_status;
-- The run list pages every run, or those in one status, newest start first and then by id,
-- across the whole install. The second index replaces the one on (status).
CREATE INDEX IF NOT EXISTS idx_workflow_runs_started
  ON remote_agent_workflow_runs(started_at, id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status_started
  ON remote_agent_workflow_runs(status, started_at, id);
DROP INDEX IF EXISTS idx_workflow_runs_status;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_conv
  ON remote_agent_workflow_runs(parent_conversation_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_user_id
  ON remote_agent_workflow_runs(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_parent_run
  ON remote_agent_workflow_runs(parent_run_id) WHERE parent_run_id IS NOT NULL;
-- An item's runs, in start order: the stopped-item read compares start times, so the key
-- carries one. It replaces the single-column index, which could not answer that comparison
-- without visiting every run of the item.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_item_started
  ON remote_agent_workflow_runs(item_id, started_at) WHERE item_id IS NOT NULL;
DROP INDEX IF EXISTS idx_workflow_runs_item;
-- An item's steps, in start order: the seek for the step an item stands at (`standingStep`).
-- Observing runs are left out, so an item a workflow keeps observing costs that seek nothing;
-- the predicate is the stop read's `stepRun` term as it states it.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_item_steps
  ON remote_agent_workflow_runs(item_id, started_at)
  WHERE item_id IS NOT NULL AND (metadata->>'observes_item') IS NULL;
-- An item's failures that have not ended (`unendedItemFailure` in item-failures.ts), so a read of one
-- item's open failures never visits its run history; the predicate is that read's own.
-- The index's absence is also what says this database has not run the UPDATE before it, which
-- ends (`run_failed: false`) the failures the earlier rule had closed for good without storing
-- it, or every old one would be listed: a step any later step followed, one deleted since
-- included, a step an end on its item saw fail, since the step that opens the item again would
-- have followed it, and a run no stop shows that a later run of its workflow followed on the item. One
-- hidden only by an open question or wait was going to be listed again and is left. A later
-- apply finds the index and marks nothing. Renaming or dropping the index would run the marking
-- again, against failures the current rule still lists.
UPDATE remote_agent_workflow_runs r
   SET metadata = r.metadata || '{"run_failed": false}'::jsonb
 WHERE to_regclass('idx_workflow_runs_open_failures') IS NULL
   AND r.status = 'failed' AND r.parent_run_id IS NULL AND r.item_id IS NOT NULL
   AND jsonb_typeof(r.metadata) = 'object'
   AND (r.metadata->>'run_failed') IS DISTINCT FROM 'false'
   AND (r.metadata->'stop_reason'->>'reason') IS DISTINCT FROM 'outcome_unknown'
   AND CASE
     WHEN (r.metadata->>'run_failed') IS NOT NULL
       OR (r.metadata->'stop_reason'->>'reason') IS NOT DISTINCT FROM 'launch_failed'
     THEN EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                   WHERE n.item_id = r.item_id AND n.workflow_name = r.workflow_name
                     AND (n.started_at, n.id) > (r.started_at, r.id))
     ELSE EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                   WHERE n.item_id = r.item_id AND (n.metadata->>'observes_item') IS NULL
                     AND (n.started_at, n.id) > (r.started_at, r.id))
       OR EXISTS (SELECT 1 FROM remote_agent_items i
                   WHERE i.id = r.item_id
                     AND (i.moved_on_at, i.moved_on_tie) > (r.started_at, r.id))
       OR EXISTS (SELECT 1 FROM remote_agent_item_ends e
                   JOIN remote_agent_item_end_runs k ON k.end_id = e.id
                   WHERE e.item_id = r.item_id AND k.run_id = r.id::text
                     AND k.execution_claim IS NOT DISTINCT FROM (r.metadata->>'execution_claim'))
   END;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_open_failures
  ON remote_agent_workflow_runs(item_id)
  WHERE item_id IS NOT NULL AND status = 'failed' AND parent_run_id IS NULL
    AND (metadata->>'run_failed') IS DISTINCT FROM 'false';
-- The failures on no item that have not ended (`unendedNoItemFailure` in item-failures.ts), by the
-- timer each belongs to, so attention's read and a timer's end never visit the run history.
-- As above, the index's absence says this database has not run the UPDATE before it, which ends
-- the failures a later run of the same workflow on no item in the project had hidden, or every old
-- one would be listed. Never rename or drop the index: that would run the marking again.
UPDATE remote_agent_workflow_runs r
   SET metadata = r.metadata || '{"run_failed": false}'::jsonb
 WHERE to_regclass('idx_workflow_runs_open_failures_no_item') IS NULL
   AND r.status = 'failed' AND r.parent_run_id IS NULL AND r.item_id IS NULL
   AND jsonb_typeof(r.metadata) = 'object'
   AND (r.metadata->>'run_failed') IS DISTINCT FROM 'false'
   AND (r.metadata->'stop_reason'->>'reason') IS DISTINCT FROM 'outcome_unknown'
   AND ((r.metadata->>'run_failed') IS NOT NULL
     OR (r.metadata->'stop_reason'->>'reason') IS NOT DISTINCT FROM 'launch_failed')
   AND EXISTS (SELECT 1 FROM remote_agent_workflow_runs n
                WHERE n.workflow_name = r.workflow_name
                  AND n.codebase_id IS NOT DISTINCT FROM r.codebase_id
                  AND n.item_id IS NULL AND n.parent_run_id IS NULL
                  AND (n.started_at, n.id) > (r.started_at, r.id));
CREATE INDEX IF NOT EXISTS idx_workflow_runs_open_failures_no_item
  ON remote_agent_workflow_runs((metadata->'timer'->>'sourceInstanceId'), (metadata->'timer'->>'bindingId'))
  WHERE item_id IS NULL AND status = 'failed' AND parent_run_id IS NULL
    AND (metadata->>'run_failed') IS DISTINCT FROM 'false';
-- The runs that failed with an unknown outcome, each listed until it is resumed or abandoned.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_outcome_unknown
  ON remote_agent_workflow_runs(id)
  WHERE status = 'failed' AND (metadata->'stop_reason'->>'reason') = 'outcome_unknown';
-- The runs the item tracker, and push notices, are not finished with (`unsettledEnd` in
-- settled-ends.ts), so their passes never read settled history; each predicate is that read's own.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_tracker_unsettled
  ON remote_agent_workflow_runs(item_id)
  WHERE item_id IS NOT NULL
    AND (tracker_settled_end IS NULL OR tracker_settled_end IS DISTINCT FROM completed_at);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_push_unsettled
  ON remote_agent_workflow_runs(completed_at)
  WHERE (push_settled_end IS NULL OR push_settled_end IS DISTINCT FROM completed_at);
-- The ended-run list: the runs that failed, and those that completed with a named outcome, by
-- when each ended. Expression and predicates are spelled as the read spells them. The first
-- index serves the run list's `endedAfter`, which takes every ending.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended
  ON remote_agent_workflow_runs(
    COALESCE(completed_at, CASE WHEN active_phase_started_at > started_at THEN active_phase_started_at ELSE started_at END),
    codebase_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended_failed
  ON remote_agent_workflow_runs(
    COALESCE(completed_at, CASE WHEN active_phase_started_at > started_at THEN active_phase_started_at ELSE started_at END),
    codebase_id)
  WHERE (status = 'failed' OR (status = 'completed' AND outcome = 'failed'));
CREATE INDEX IF NOT EXISTS idx_workflow_runs_ended_named
  ON remote_agent_workflow_runs(
    COALESCE(completed_at, CASE WHEN active_phase_started_at > started_at THEN active_phase_started_at ELSE started_at END),
    completed_outcome, codebase_id)
  WHERE status = 'completed' AND outcome IS NULL AND completed_outcome IS NOT NULL;
-- Open-work inbox (#2747): adopter lookup by adopted run.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_adopted_from
  ON remote_agent_workflow_runs(adopted_from_run_id) WHERE adopted_from_run_id IS NOT NULL;
-- Partial index for efficient staleness queries on running workflows
CREATE INDEX IF NOT EXISTS idx_workflow_runs_last_activity
  ON remote_agent_workflow_runs(last_activity_at)
  WHERE status = 'running';
-- Live runs only, so admission's reads and the path lock's lookup never read terminal history.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_live
  ON remote_agent_workflow_runs(started_at, id)
  WHERE status IN ('pending', 'running', 'paused');
CREATE INDEX IF NOT EXISTS idx_workflow_runs_live_path
  ON remote_agent_workflow_runs(working_path)
  WHERE status IN ('pending', 'running', 'paused');
-- The wake pass's candidates: paused runs and failed runs with an untriggered quota schedule.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_wake
  ON remote_agent_workflow_runs(status)
  WHERE (status = 'paused' OR (status = 'failed'
    AND metadata->'scheduled_resume'->>'resumeAt' IS NOT NULL
    AND metadata->'scheduled_resume'->>'triggeredAt' IS NULL));
-- The checkout holder read's lookups, one per way a run is attached to a checkout, so it never
-- reads run history. Each expression is spelled as the read spells it.
CREATE INDEX IF NOT EXISTS idx_workflow_runs_codebase_path
  ON remote_agent_workflow_runs(codebase_id, working_path) WHERE working_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_env
  ON remote_agent_workflow_runs((metadata->>'isolation_env_id'))
  WHERE metadata->>'isolation_env_id' IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_owned_env
  ON remote_agent_workflow_runs((metadata->'owned_worktree'->>'envId'))
  WHERE metadata->'owned_worktree'->>'envId' IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_handoff_from
  ON remote_agent_workflow_runs((metadata->'checkout_handoff'->>'runId'))
  WHERE metadata->'checkout_handoff'->>'runId' IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workflow_runs_asks_worktree
  ON remote_agent_workflow_runs(codebase_id, (metadata->'asks_checkout'->>'worktree'))
  WHERE metadata->'asks_checkout'->>'worktree' IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_state_revisions_created_at ON remote_agent_state_revisions(created_at);

CREATE INDEX IF NOT EXISTS idx_resource_start_queue
  ON remote_agent_resource_start_requests(resource_key, status, queue_position);
CREATE INDEX IF NOT EXISTS idx_resource_start_host_queue
  ON remote_agent_resource_start_requests(host_id, status, resource_key, queue_position);
-- An item's queued and skipped starts, and a receipt binding's start (the item read).
CREATE INDEX IF NOT EXISTS idx_resource_start_item
  ON remote_agent_resource_start_requests(item_id, status);
CREATE INDEX IF NOT EXISTS idx_resource_start_receipt
  ON remote_agent_resource_start_requests(receipt_id, binding_id);
-- Look up retries of a receipt without indexing unrelated deliveries.
CREATE INDEX IF NOT EXISTS idx_start_receipts_retries_receipt_id
  ON remote_agent_start_receipts(retries_receipt_id) WHERE retries_receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_start_binding_preparation
  ON remote_agent_start_receipt_bindings(host_id, preparation_status, created_at);
-- The start ledger's three reads — preparing bindings, held starts and refusals, run by the hold
-- commands and the item readers — each ask for a preparation status and no host, so the index
-- above cannot serve them. Preparing and rejected order by updated_at, binding_id; the held starts
-- merge pending and failed and order by created_at, binding_id, so their rows are sorted either
-- way. One index is enough.
CREATE INDEX IF NOT EXISTS idx_start_binding_status_updated
  ON remote_agent_start_receipt_bindings(preparation_status, updated_at, binding_id);
-- The starts that name one item, by the binding's own key or its receipt's (the item read,
-- start-bindings-sql.ts).
CREATE INDEX IF NOT EXISTS idx_start_binding_item_key
  ON remote_agent_start_receipt_bindings(item_key) WHERE item_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_start_receipts_item_key
  ON remote_agent_start_receipts(item_key) WHERE item_key IS NOT NULL;
-- The starts handed one run's checkout (the checkout holder read).
CREATE INDEX IF NOT EXISTS idx_start_binding_checkout_from
  ON remote_agent_start_receipt_bindings(((checkout_from::jsonb)->>'runId'))
  WHERE (checkout_from::jsonb)->>'runId' IS NOT NULL;
-- The starts withdrawn unprepared or refused (an item's withdrawn starts): few, so the
-- rows are the index.
CREATE INDEX IF NOT EXISTS idx_start_binding_withdrawn
  ON remote_agent_start_receipt_bindings(withdrawn_at) WHERE withdrawn_at IS NOT NULL;
-- The starts refused in a time window (what stopped around a stop, and the ended-run list).
CREATE INDEX IF NOT EXISTS idx_start_binding_refused
  ON remote_agent_start_receipt_bindings(refused_at) WHERE refused_at IS NOT NULL;
-- The start an id names.
CREATE UNIQUE INDEX IF NOT EXISTS idx_start_binding_start_id
  ON remote_agent_start_receipt_bindings(start_id) WHERE start_id IS NOT NULL;

-- Workflow events
CREATE INDEX IF NOT EXISTS idx_workflow_events_run_id
  ON remote_agent_workflow_events(workflow_run_id);
CREATE INDEX IF NOT EXISTS idx_workflow_events_type
  ON remote_agent_workflow_events(event_type);
-- Per-run reads of chosen event types (runEventsSql), without reading the
-- high-volume provider_event rows of each run.
CREATE INDEX IF NOT EXISTS idx_workflow_events_run_type
  ON remote_agent_workflow_events(workflow_run_id, event_type);
-- Global created_at index. No cross-run created_at reader remains; it stays
-- because shipped schema is additive-only.
CREATE INDEX IF NOT EXISTS idx_workflow_events_created_at
  ON remote_agent_workflow_events(created_at);
-- Metric completions (listMetricRecords). Its predicate must equal the query's.
CREATE INDEX IF NOT EXISTS idx_workflow_events_metrics
  ON remote_agent_workflow_events(created_at)
  WHERE event_type = 'node_completed'
    AND data->'structured_output'->>'metrics' IS NOT NULL;
-- Tie-breaker order within a run; NULL for rows written before event_order
-- existed, which the partial predicate keeps out of the unique constraint.
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_events_run_order
  ON remote_agent_workflow_events(workflow_run_id, event_order)
  WHERE event_order IS NOT NULL;

-- Workflow node sessions
CREATE INDEX IF NOT EXISTS idx_workflow_node_sessions_scope
  ON remote_agent_workflow_node_sessions(scope_key);
CREATE INDEX IF NOT EXISTS idx_workflow_node_sessions_workflow
  ON remote_agent_workflow_node_sessions(workflow_name);

-- Messages
CREATE INDEX IF NOT EXISTS idx_messages_conversation_id
  ON remote_agent_messages(conversation_id, created_at ASC);

-- Browsers that asked for a push alert when a run needs a decision.
CREATE TABLE IF NOT EXISTS remote_agent_web_push_subscriptions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES remote_agent_users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- MCP clients' webhook subscriptions to events (`events/subscribe` on /mcp), one row per live
-- subscription; the server deletes it when the subscription ends. Both secrets are encrypted
-- with the key stored credentials use. token_kind and token_hash find the token that made or last
-- refreshed it, never the token itself: a subscription ends with its token.
CREATE TABLE IF NOT EXISTS remote_agent_mcp_event_subscriptions (
  id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  event_name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  callback_url TEXT NOT NULL,
  secret_encrypted TEXT NOT NULL,
  previous_secret_encrypted TEXT,
  previous_secret_expires_at TIMESTAMPTZ,
  token_kind TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

-- The global feed pages by commit order independently of run membership.
CREATE INDEX IF NOT EXISTS idx_workflow_events_order
  ON remote_agent_workflow_events(event_order);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_event_archive_order
  ON remote_agent_workflow_event_archive(event_order);

-- The archive trigger copies an event row by position, and CREATE TABLE AS ran
-- only once. Give the archive every column a later ADD COLUMN gave the events
-- table, in the same order, so deleting an event never fails on a shape mismatch.
DO $$
DECLARE
  missing record;
BEGIN
  FOR missing IN
    SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a
     WHERE a.attrelid = 'remote_agent_workflow_events'::regclass
       AND a.attnum > 0 AND NOT a.attisdropped
       AND NOT EXISTS (
         SELECT 1 FROM pg_attribute b
          WHERE b.attrelid = 'remote_agent_workflow_event_archive'::regclass
            AND b.attname = a.attname AND NOT b.attisdropped)
     ORDER BY a.attnum
  LOOP
    EXECUTE format('ALTER TABLE remote_agent_workflow_event_archive ADD COLUMN %I %s',
      missing.attname, missing.type);
  END LOOP;
END $$;
