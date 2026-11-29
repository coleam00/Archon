/**
 * Read persisted item/link/merge/run facts from SQL for `@archon/workflows/derived-attention-items`.
 * Keeps SQLite and PostgreSQL queries aligned without adding any new table or column.
 */
import { existsSync } from 'node:fs';
import { canonicalizeProjectPath } from '@archon/paths';
import { projectKeyForCodebase } from '@archon/paths/archon-paths';
import type {
  DerivedAttentionFacts,
  DerivedAttentionLink,
  DerivedAttentionLinkedBinding,
  DerivedAttentionMerge,
  DerivedAttentionProject,
  DerivedAttentionRun,
} from '@archon/workflows/derived-attention-items';
import type { IdentifiedAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import type { WorkflowItem, WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { registeredProjectKeyForPath } from '../services/codebase-checkout-resolver';
import * as codebaseDb from './codebases';
import { getDatabaseType, pool } from './connection';
import { heldIntent } from './install-hold';
import { getHoldingItemEnd } from './item-ends';
import { launchRunsStep, stepRun } from './item-step';
import { listOpenItemWaits } from './item-waits';
import { toHydratedTimestamp } from './timestamps';
import { parseJsonObject } from './workflow-run-normalization';

interface LinkFactRow {
  kind: 'part_of' | 'depends_on';
  created_at: string | Date;
  from_id: string;
  from_project_key: string;
  from_key: string;
  from_title: string | null;
  to_id: string;
  to_project_key: string;
  to_key: string;
  to_title: string | null;
}

interface MergeFactRow {
  merged_at: string | Date;
  id: string;
  project_key: string;
  key: string;
  title: string | null;
}

interface RunFactRow {
  id: string;
  item_id: string;
  workflow_name: string;
  status: WorkflowRun['status'];
  completed_outcome: string | null;
  started_at: string | Date;
  completed_at: string | Date | null;
  metadata: unknown;
  project_key: string;
  item_key: string;
  item_title: string | null;
}

const iso = (value: string | Date): string => toHydratedTimestamp(value).toISOString();

function itemFrom(id: string, projectKey: string, key: string, title: string | null): WorkflowItem {
  return { id, projectKey, key, title };
}

async function readLinks(): Promise<DerivedAttentionLink[]> {
  const result = await pool.query<LinkFactRow>(
    `SELECT l.kind, l.created_at,
            CAST(f.id AS TEXT) AS from_id, f.project_key AS from_project_key, f.key AS from_key, f.title AS from_title,
            CAST(t.id AS TEXT) AS to_id, t.project_key AS to_project_key, t.key AS to_key, t.title AS to_title
     FROM remote_agent_item_links l
     JOIN remote_agent_items f ON f.id = l.from_item_id
     JOIN remote_agent_items t ON t.id = l.to_item_id
     WHERE l.ended_at IS NULL AND l.kind IN ('part_of', 'depends_on')
     ORDER BY l.seq`
  );
  return result.rows.map(row => ({
    kind: row.kind,
    createdAt: iso(row.created_at),
    from: itemFrom(row.from_id, row.from_project_key, row.from_key, row.from_title),
    to: itemFrom(row.to_id, row.to_project_key, row.to_key, row.to_title),
  }));
}

async function readMerges(): Promise<DerivedAttentionMerge[]> {
  const result = await pool.query<MergeFactRow>(
    `SELECT m.merged_at, CAST(i.id AS TEXT) AS id, i.project_key, i.key, i.title
     FROM remote_agent_item_merges m
     JOIN remote_agent_items i ON i.id = m.item_id`
  );
  return result.rows.map(row => ({
    mergedAt: iso(row.merged_at),
    item: itemFrom(row.id, row.project_key, row.key, row.title),
  }));
}

async function readCandidateStepRuns(): Promise<DerivedAttentionRun[]> {
  const tie = getDatabaseType() === 'sqlite' ? 'r.rowid' : 'r.id';
  const result = await pool.query<RunFactRow>(
    `SELECT CAST(r.id AS TEXT) AS id, CAST(r.item_id AS TEXT) AS item_id,
            r.workflow_name, r.status, r.completed_outcome, r.started_at, r.completed_at, r.metadata,
            i.project_key, i.key AS item_key, i.title AS item_title
     FROM remote_agent_workflow_runs r
     JOIN remote_agent_items i ON i.id = r.item_id
     WHERE r.item_id IS NOT NULL
       AND r.parent_run_id IS NULL
       AND ${stepRun('r')}
       AND (
         EXISTS (
           SELECT 1 FROM remote_agent_item_links l
           WHERE l.ended_at IS NULL AND l.kind IN ('part_of', 'depends_on')
             AND (l.from_item_id = i.id OR l.to_item_id = i.id)
         )
         OR (
           NOT EXISTS (SELECT 1 FROM remote_agent_item_merges m WHERE m.item_id = i.id)
           AND EXISTS (
             SELECT 1 FROM remote_agent_item_merges m
             JOIN remote_agent_items mi ON mi.id = m.item_id
             WHERE mi.project_key = i.project_key
           )
         )
       )
     ORDER BY r.started_at ASC, ${tie} ASC`
  );
  return result.rows.map(row => {
    const metadata = parseJsonObject(row.metadata) ?? {};
    return {
      id: row.id,
      itemId: row.item_id,
      item: itemFrom(row.item_id, row.project_key, row.item_key, row.item_title),
      workflowName: row.workflow_name,
      status: row.status,
      completedOutcome: row.completed_outcome,
      startedAt: iso(row.started_at),
      completedAt: row.completed_at === null ? null : iso(row.completed_at),
      stopped: readItemStopped(metadata) !== undefined,
    };
  });
}

function resolveProjectKeyForBinding(
  cwd: string,
  projectsByCwd: ReadonlyMap<string, string>,
  resolvedCache: Map<string, Promise<string | null>>
): Promise<string | null> {
  const direct = projectsByCwd.get(cwd);
  if (direct !== undefined) return Promise.resolve(direct);
  let cached = resolvedCache.get(cwd);
  if (cached === undefined) {
    cached = !existsSync(cwd)
      ? Promise.resolve(null)
      : (async () => {
          try {
            const canonical = await canonicalizeProjectPath(cwd);
            return (
              projectsByCwd.get(canonical) ?? (await registeredProjectKeyForPath(cwd, codebaseDb))
            );
          } catch {
            return null;
          }
        })();
    resolvedCache.set(cwd, cached);
  }
  return cached;
}

async function readSimpleIdSets(
  projects: Readonly<Record<string, DerivedAttentionProject>>
): Promise<{
  queuedOrHeldItemIds: string[];
  openAskItemIds: string[];
  priorityItemIds: string[];
}> {
  const [queued, heldBindings, openAsks, priorities] = await Promise.all([
    pool.query<{ item_id: string; launch: unknown }>(
      `SELECT CAST(item_id AS TEXT) AS item_id, launch
       FROM remote_agent_resource_start_requests
       WHERE item_id IS NOT NULL AND status = 'queued'`
    ),
    pool.query<{ item_id: string; project_key: string; intent: unknown }>(
      `SELECT CAST(i.id AS TEXT) AS item_id, i.project_key, b.intent
       FROM remote_agent_start_receipt_bindings b
       JOIN remote_agent_start_receipts r ON r.id = b.receipt_id
       JOIN remote_agent_items i ON i.key = COALESCE(b.item_key, r.item_key)
       WHERE b.preparation_status IN ('pending', 'preparing')`
    ),
    pool.query<{ item_id: string }>(
      'SELECT DISTINCT CAST(item_id AS TEXT) AS item_id FROM remote_agent_item_asks WHERE closed_as IS NULL'
    ),
    pool.query<{ item_id: string }>(
      'SELECT CAST(item_id AS TEXT) AS item_id FROM remote_agent_item_priorities'
    ),
  ]);
  const queuedIds = new Set<string>();
  for (const row of queued.rows) {
    if (launchRunsStep(row.launch)) queuedIds.add(row.item_id);
  }
  if (heldBindings.rows.length > 0) {
    const projectsByCwd = new Map<string, string>();
    for (const [projectKey, project] of Object.entries(projects)) {
      projectsByCwd.set(project.defaultCwd, projectKey);
    }
    const resolvedCache = new Map<string, Promise<string | null>>();
    for (const row of heldBindings.rows) {
      const intent = heldIntent(row.intent);
      if (intent === null) continue;
      const launchProject = await resolveProjectKeyForBinding(
        intent.cwd,
        projectsByCwd,
        resolvedCache
      );
      if (launchProject === row.project_key) queuedIds.add(row.item_id);
    }
  }
  return {
    queuedOrHeldItemIds: [...queuedIds],
    openAskItemIds: openAsks.rows.map(row => row.item_id),
    priorityItemIds: priorities.rows.map(row => row.item_id),
  };
}

async function readHoldingEnds(itemIds: readonly string[]): Promise<{
  holdingEndItemIds: string[];
  unreadableEndItemIds: string[];
  degraded: IdentifiedAttentionDegraded[];
}> {
  const checks = await Promise.all(
    itemIds.map(async itemId => ({ itemId, end: await getHoldingItemEnd(itemId) }))
  );
  const holdingEndItemIds: string[] = [];
  const unreadableEndItemIds: string[] = [];
  const degraded: IdentifiedAttentionDegraded[] = [];
  for (const { itemId, end } of checks) {
    if (end === null) continue;
    if ('type' in end) {
      unreadableEndItemIds.push(itemId);
      degraded.push(end);
      continue;
    }
    holdingEndItemIds.push(itemId);
  }
  return { holdingEndItemIds, unreadableEndItemIds, degraded };
}

async function readProjectsByKey(): Promise<Record<string, DerivedAttentionProject>> {
  const projects: Record<string, DerivedAttentionProject> = {};
  for (const codebase of await codebaseDb.listCodebases()) {
    const key = projectKeyForCodebase(codebase, codebase.default_cwd);
    projects[key] = { id: codebase.id, name: codebase.name, defaultCwd: codebase.default_cwd };
  }
  return projects;
}

/** Collect persisted facts used to derive unheld seat items (`next_member_ready`, `stale_ready`). */
export async function listDerivedAttentionFacts(options?: {
  readLinkedBindings?: () => Promise<readonly DerivedAttentionLinkedBinding[]>;
}): Promise<DerivedAttentionFacts> {
  const projects = await readProjectsByKey();
  const [links, merges, stepRuns, simpleSets, openWaits, linkedBindings] = await Promise.all([
    readLinks(),
    readMerges(),
    readCandidateStepRuns(),
    readSimpleIdSets(projects),
    listOpenItemWaits(),
    options?.readLinkedBindings?.() ??
      Promise.resolve<readonly DerivedAttentionLinkedBinding[]>([]),
  ]);
  const candidateIds = [
    ...new Set([
      ...links.flatMap(link => [link.from.id, link.to.id]),
      ...stepRuns.map(run => run.itemId),
    ]),
  ];
  const { holdingEndItemIds, unreadableEndItemIds, degraded } = await readHoldingEnds(candidateIds);
  return {
    links,
    merges,
    holdingEndItemIds,
    unreadableEndItemIds,
    degraded,
    stepRuns,
    openWaits,
    projects,
    linkedBindings,
    ...simpleSets,
  };
}
