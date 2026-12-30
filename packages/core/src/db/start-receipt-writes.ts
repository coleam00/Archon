import { randomUUID } from 'node:crypto';
import { storedBindingRefusal, storedProblem } from '@archon/workflows/schemas/binding-refusal';
import { SourceReceiptDigestConflictError } from '@archon/workflows/resource-start-store';
import {
  ItemStartsMovedError,
  RefusedStartReplacedError,
  RefusedStartWithdrawnError,
} from '@archon/workflows/schemas/start-acceptance';
import {
  type KeptSourceMessage,
  ObservationMetNoWaitError,
} from '@archon/workflows/webhook-source-plugin';
import { StartGrantRefusedError, type StartGrant } from '@archon/workflows/schemas/start-grant';
import {
  type ResourceStartBindingIntent,
  type SourceReceiptAcceptance,
  startCause,
  type StartCause,
} from '@archon/workflows/schemas/resource-start';
import { splitEventDerived } from '@archon/workflows/schemas/event-derived-intent';
import { oncePerCheckout } from '../services/codebase-checkout-resolver';
import { foreignRepo } from '../services/registration-remote';
import { getDatabase } from './connection';
import { ACT_COLUMNS, actColumns } from './item-act';
import { giveItemPriority } from './item-priorities';
import {
  openWaitingRuns,
  resolveWakes,
  type PreparedWake,
  type StartIds,
  type WakeMapping,
} from './item-waits';
import { ensureItemInProject } from './items';
import {
  causingRun,
  dropAnsweredRefusal,
  dropRestartRefusals,
  recordedStartId,
  recordRefusedHandoffStops,
} from './item-stops';
import { keepMessage, settleKeptMessages } from './kept-messages';
import { recordRefusalRunsSeen } from './refused-starts';
import { closeRefusalsReplacedByStart } from './replaced-starts';
import { firstReceiptOf, retryingReceiptSql } from './retry-chain';
import { openRestarts } from './run-repairs';
import type { TransactionQuery as Query } from './resource-slots';
import { takeTurn } from './take-turn';
import { getLog } from './workflow-run-shared';

/**
 * Record a receipt. A binding that wakes a wait is resolved against the open waits in the
 * same transaction (`resolveWakes`), with its launch's project from `projectOf`, whether
 * the launch checkout has a remote for the repository the wake names, and,
 * for one that carries `{ input }` reads, the problems `wakes.inputProblems` finds for each
 * run it could wake, both read first.
 * An observation that meets no wait is not recorded; see `ObservationMetNoWaitError`.
 * The resolution runs only after this transaction has claimed the delivery by writing the
 * receipt's row: a concurrent delivery with the same identity waits on that row and then
 * replays, so it can never close a wait (one opened since, say) for a receipt that is not
 * recorded.
 * Each start is recorded with the project of its folder (`startProjects`), and the item it names is
 * written there with the receipt (`startItems`), so item reads show the start before it is
 * prepared. One whose folder gives no project yet has its item written when it is prepared.
 * With `grant`, the receipt is a retry an operator granted one more start past its limit
 * (`IResourceStartStore.acceptGrantedRetry`), and the grant is recorded in the same write
 * (`recordStartGrant`); a replay records none and throws, rolling back.
 * With `startsSeen`, it is recorded only while its item still has that many receipts
 * (`assertItemUnmoved`).
 * A restart of a run whose earlier restart is open is a replay of that one (`replayedRestart`).
 * A retry is recorded only while the refused start it names was neither withdrawn nor replaced
 * (`assertRefusalOpen`).
 * With `keep`, the message is kept when the binding's source refused it (`keepMessage`); a retry
 * removes the one no refusal needs any more (`settleKeptMessages`).
 */
export async function acceptStartReceipt(
  input: SourceReceiptAcceptance,
  projectOf: (cwd: string) => Promise<StartProject | null> = async () => null,
  /** What a wake binding carries from the waiting run; see `WakeMapping`. */
  wakes?: WakeMapping,
  {
    grant,
    startsSeen,
    keep,
  }: { grant?: StartGrant; startsSeen?: number; keep?: KeptSourceMessage } = {}
): Promise<{ receiptId: string; replay: boolean }> {
  const projectAt = oncePerCheckout(projectOf);
  const prepared = new Map<string, PreparedWake>();
  for (const binding of input.bindings) {
    const { wake } = binding;
    if (wake === undefined) continue;
    const inputProblems = new Map<string, readonly string[]>();
    // Definitions are read only for a wake that carries an `{ input }` read, and only of the
    // runs it could meet: one that maps event fields or answers alone reads nothing more.
    const readsRunInputs = Object.values(wake.inputs ?? {}).some(source => 'input' in source);
    if (readsRunInputs && wakes !== undefined)
      for (const waiting of await openWaitingRuns(wake))
        inputProblems.set(waiting.runId, await wakes.inputProblems({ ...binding, wake }, waiting));
    prepared.set(binding.bindingId, {
      projectKey: (await projectAt(binding.launch.cwd))?.key ?? null,
      ...(wake.repo && {
        foreignRepo: await foreignRepo(binding.launch.cwd, wake.repo, wake.remoteAliases ?? {}),
      }),
      inputProblems,
    });
  }
  const projects = await startProjects(input, projectAt);
  const items = startItems(input, projects);
  const cause = startCause(input.receipt);
  const retried = retriedRefusals(input);
  return getDatabase().withTransaction(async query => {
    await assertItemUnmoved(query, input, startsSeen);
    for (const refused of retried) await assertRefusalOpen(query, refused);
    const accepted =
      (await replayedRestart(query, cause)) ??
      (await insertStartReceipt(
        query,
        input,
        prepared.size === 0
          ? undefined
          : async (claimed, startIds) =>
              metSomeWait(
                input,
                await resolveWakes(query, claimed, prepared, startIds, wakes?.start)
              ),
        keep,
        projects
      ));
    if (grant !== undefined) await recordStartGrant(query, input, grant, accepted);
    // Only the acceptance that claims the delivery writes items, gives priority or records a
    // stop; a replay changes nothing.
    if (!accepted.replay) {
      await writeStartItems(query, items, input.receipt.priority === true);
      // A retry (`retry-start.ts`) replaces the refusal it retries on its causing run's stop:
      // refused again at the hand-off, its own refusal shows there, as the write that
      // completes a run or settles asks records one.
      for (const refused of retried) await dropAnsweredRefusal(query, refused);
      // A restart replaces its run's earlier refused restarts on that run's stop the same way.
      if (cause.kind === 'restart') await dropRestartRefusals(query, cause.runId);
      await recordRefusedHandoffStops(query, [input]);
      // Last: its turn is the last lock this write takes.
      if (input.receipt.retries !== undefined)
        await settleKeptMessages(query, input.receipt.retries);
    }
    return accepted;
  });
}

/** See `IStartAcceptanceStore.recordAnswerOwed`. */
export async function recordAnswerOwed(receiptId: string, owed: boolean): Promise<void> {
  await getDatabase().query(
    `UPDATE remote_agent_start_receipts SET answer_owed = ${owed ? 'TRUE' : 'NULL'} WHERE id = $1`,
    [receiptId]
  );
}

async function countItemReceipts(query: Query, itemKey: string): Promise<number> {
  const counted = await query<{ receipts: number | string }>(
    `SELECT COUNT(*) AS receipts FROM remote_agent_start_receipts r
     WHERE r.item_key = $1 OR EXISTS (
       SELECT 1 FROM remote_agent_start_receipt_bindings b
       WHERE b.receipt_id = r.id AND b.item_key = $1)`,
    [itemKey]
  );
  // PostgreSQL counts in a bigint, which its driver returns as text.
  return Number(counted.rows[0]?.receipts);
}

/** See `IStartAcceptanceStore.countItemStartReceipts`. */
export function countItemStartReceipts(itemKey: string): Promise<number> {
  return countItemReceipts((sql, params) => getDatabase().query(sql, params), itemKey);
}

type RefusedBinding = { receiptId: string; bindingId: string };

/** The refused starts the receipt `input` retries, or none for any other start. */
function retriedRefusals({
  receipt: { retries },
  bindings,
  evaluatedBindings = [],
}: SourceReceiptAcceptance): RefusedBinding[] {
  return retries === undefined
    ? []
    : [...bindings, ...evaluatedBindings].map(({ bindingId }) => ({
        receiptId: retries,
        bindingId,
      }));
}

/**
 * The turn a retry and a withdrawal of one refused start take, each before it looks for the
 * other: a retry writes only its own receipt, never the refused row, so that row alone would let
 * both through.
 */
export async function takeRefusedStartTurn(query: Query, refused: RefusedBinding): Promise<void> {
  await takeTurn(query, ['refused-start', `${refused.receiptId}:${refused.bindingId}`]);
}

/**
 * Refuses a retry of a refused start that was withdrawn (`withdrawStartBinding`) or that later work
 * replaced (`closeReplaced`). One retried before that end was seen replays its retry.
 */
async function assertRefusalOpen(query: Query, refused: RefusedBinding): Promise<void> {
  await takeRefusedStartTurn(query, refused);
  const { receiptId, bindingId } = refused;
  const ended = await query<{ start_id: string | null; replaced_by: string | null }>(
    `SELECT b.start_id, CAST(b.replaced_by AS TEXT) AS replaced_by
       FROM remote_agent_start_receipt_bindings b
      WHERE b.receipt_id = $1 AND b.binding_id = $2
        AND (b.withdrawn_at IS NOT NULL
          OR (b.replaced_at IS NOT NULL AND NOT EXISTS (${retryingReceiptSql})))`,
    [receiptId, bindingId]
  );
  const [row] = ended.rows;
  if (row === undefined) return;
  const start = { startId: row.start_id, receiptId, bindingId };
  throw row.replaced_by === null
    ? new RefusedStartWithdrawnError(start)
    : new RefusedStartReplacedError(start, row.replaced_by);
}

/**
 * For a restart of a run whose earlier restart is open (`openRestarts`), the replay of that
 * one; undefined for every other start. Restarts of one run take turns.
 */
async function replayedRestart(
  query: Query,
  cause: StartCause
): Promise<{ receiptId: string; replay: true } | undefined> {
  if (cause.kind !== 'restart') return undefined;
  await takeTurn(query, ['restart', cause.runId]);
  const open = (await openRestarts([cause.runId], query)).get(cause.runId);
  return open && { receiptId: open.receiptId, replay: true };
}

/**
 * Refuses a guarded write (one with `startsSeen`) unless the receipt's item key still has that
 * many receipts. Guarded writes on one key take turns (`takeTurn`).
 */
async function assertItemUnmoved(
  query: Query,
  input: SourceReceiptAcceptance,
  startsSeen: number | undefined
): Promise<void> {
  if (startsSeen === undefined) return;
  const { itemKey } = input.receipt;
  if (itemKey === undefined) throw new Error('A guarded start must name its item.');
  await takeTurn(query, ['item-starts', itemKey]);
  if ((await countItemReceipts(query, itemKey)) !== startsSeen)
    throw new ItemStartsMovedError(itemKey);
}

/**
 * `resolved`, unless `input` is an observation that met no wait: then the receipt's
 * transaction rolls back (`ObservationMetNoWaitError`). A refused start is still recorded.
 */
function metSomeWait(
  input: SourceReceiptAcceptance,
  resolved: SourceReceiptAcceptance
): SourceReceiptAcceptance {
  const observed =
    input.bindings.length > 0 &&
    input.bindings.every(binding => binding.wake?.observedItemKey !== undefined);
  const unmet =
    resolved.outcome === 'unmatched' &&
    (resolved.evaluatedBindings ?? []).every(binding => binding.status === 'unmatched');
  if (observed && unmet) throw new ObservationMetNoWaitError(resolved.reason ?? 'no open wait');
  return resolved;
}

/**
 * Record `grant` for the retry `input` matched, keyed by the first receipt of its retry chain
 * and its binding, so a refusal is granted once however often it is retried. A grant no start
 * used yet (its retry was refused before admission used it) moves to this retry; a used one
 * refuses the write, and so does an earlier retry of the same refusal, which `accepted` replays.
 * Admission marks it used (`countStartLimits`).
 */
async function recordStartGrant(
  query: Query,
  input: SourceReceiptAcceptance,
  grant: StartGrant,
  { receiptId, replay }: { receiptId: string; replay: boolean }
): Promise<void> {
  const [binding] = input.bindings;
  const { retries } = input.receipt;
  if (input.outcome !== 'matched' || binding === undefined || retries === undefined)
    throw new Error('A grant is recorded only with a retry that makes one start.');
  if (replay) {
    const retry = { receiptId, bindingId: binding.bindingId };
    const startId = await recordedStartId(query, retry);
    throw new StartGrantRefusedError({ kind: 'retried', retry: { startId, ...retry } });
  }
  const granted = await query(
    `INSERT INTO remote_agent_start_grants
       (refusal_receipt_id, binding_id, item_id, retry_receipt_id, limit_name, ${ACT_COLUMNS})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (refusal_receipt_id, binding_id) DO UPDATE
       SET item_id = excluded.item_id, retry_receipt_id = excluded.retry_receipt_id,
           limit_name = excluded.limit_name, by_declared = excluded.by_declared,
           by_user_id = excluded.by_user_id, by_proof = excluded.by_proof, via = excluded.via,
           from_run_id = excluded.from_run_id, from_node_path = excluded.from_node_path,
           created_at = excluded.created_at
       WHERE remote_agent_start_grants.request_id IS NULL`,
    [
      await firstReceiptOf(query, retries),
      binding.bindingId,
      grant.itemId,
      input.receipt.id,
      grant.limitName,
      ...actColumns(grant.act),
    ]
  );
  if (granted.rowCount === 0) throw new StartGrantRefusedError({ kind: 'used' });
}

/** A project as a start records it, by its id, and its item, by its key. */
export interface StartProject {
  id: string;
  key: string;
}

/**
 * The project of each binding's folder, by binding id. A folder that does not resolve leaves its
 * binding out: the start is still accepted, since preparation resolves the folder again and owns
 * its refusal. It fails a receipt that asks for priority, which its item takes now.
 */
async function startProjects(
  { receipt, bindings, evaluatedBindings = [] }: SourceReceiptAcceptance,
  projectAt: (cwd: string) => Promise<StartProject | null>
): Promise<ReadonlyMap<string, StartProject>> {
  const projects = new Map<string, StartProject>();
  const launches = [
    ...bindings.map(({ bindingId, launch }) => ({ bindingId, cwd: launch.cwd })),
    ...evaluatedBindings.flatMap(({ bindingId, intent }) =>
      intent === undefined ? [] : [{ bindingId, cwd: intent.launch.cwd }]
    ),
  ];
  for (const { bindingId, cwd } of launches) {
    try {
      const project = await projectAt(cwd);
      if (project !== null) projects.set(bindingId, project);
    } catch (err) {
      if (receipt.priority) throw err;
      getLog().warn(
        { err, cwd, receiptId: receipt.id, bindingId },
        'start_receipt.project_unresolved'
      );
    }
  }
  return projects;
}

type StartItem = { projectKey: string; key: string };

/**
 * The item each start of a receipt names, in the project of its folder. A wake names none
 * here: it starts on the item of the wait it meets, which exists, or starts nothing. A receipt
 * asking for priority (`trigger fire --priority`) must name its item, in a registered project.
 */
function startItems(
  { receipt, bindings }: SourceReceiptAcceptance,
  projects: ReadonlyMap<string, StartProject>
): StartItem[] {
  if (receipt.priority && receipt.itemKey === undefined)
    throw new Error('A receipt that asks for priority must name its item.');
  const items: StartItem[] = [];
  for (const { bindingId, itemKey, launch, wake } of bindings) {
    const key = itemKey ?? receipt.itemKey;
    if (key === undefined || wake !== undefined) continue;
    const project = projects.get(bindingId);
    if (project !== undefined) items.push({ projectKey: project.key, key });
    else if (receipt.priority)
      throw new Error(
        `Cannot give item '${key}' priority: '${launch.cwd}' is not a registered project.`
      );
  }
  return items;
}

/** Write the items `startItems` found, each given priority when the receipt asks for it. */
async function writeStartItems(
  query: Query,
  items: readonly StartItem[],
  priority: boolean
): Promise<void> {
  for (const { projectKey, key } of items) {
    const itemId = await ensureItemInProject(query, projectKey, key);
    if (priority) await giveItemPriority(query, itemId);
  }
}

/**
 * The starts a run's end causes, accepted inside the write that ends it: those this write
 * recorded, not the replays.
 */
export async function insertCausedStarts(
  query: Query,
  receipts: readonly SourceReceiptAcceptance[]
): Promise<SourceReceiptAcceptance[]> {
  const written: SourceReceiptAcceptance[] = [];
  for (const receipt of receipts)
    if (!(await insertStartReceipt(query, receipt)).replay) written.push(receipt);
  return written;
}

/**
 * Accept one receipt inside the caller's transaction: the one body behind
 * `acceptStartReceipt` and the run end that causes starts, so the two cannot
 * write a receipt differently. A delivery already recorded is a replay, or a conflict
 * when its content differs. `resolve`, when given, runs only once this write has claimed
 * the delivery and decides the bindings and outcome actually recorded. `keep` is kept when
 * one of those was rejected before a start was recorded. `projects` are the projects of its
 * bindings' folders, by binding id; without them see `projectWithoutFolder`.
 */
export async function insertStartReceipt(
  query: Query,
  input: SourceReceiptAcceptance,
  resolve?: (
    claimed: SourceReceiptAcceptance,
    startIds: StartIds
  ) => Promise<SourceReceiptAcceptance>,
  keep?: KeptSourceMessage,
  projects?: ReadonlyMap<string, StartProject>
): Promise<{ receiptId: string; replay: boolean }> {
  const inserted = await query(
    `INSERT INTO remote_agent_start_receipts
     (id, source_instance_id, delivery_id, content_digest, received_at, occurred_at, source_actor, outcome, reason, item_key, retries_receipt_id, fired_source)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT DO NOTHING`,
    [
      input.receipt.id,
      input.receipt.sourceInstanceId,
      input.receipt.deliveryId,
      input.receipt.contentDigest,
      input.receipt.receivedAt,
      input.receipt.occurredAt,
      JSON.stringify(input.receipt.sourceActor),
      input.outcome,
      input.reason ?? null,
      input.receipt.itemKey ?? null,
      input.receipt.retries ?? null,
      input.receipt.firedSource === undefined ? null : JSON.stringify(input.receipt.firedSource),
    ]
  );
  if (inserted.rowCount === 0) {
    if (input.receipt.deliveryId === null) {
      throw new Error(`Source receipt id '${input.receipt.id}' already exists`);
    }
    const found = await query<{ id: string; content_digest: string }>(
      'SELECT id, content_digest FROM remote_agent_start_receipts WHERE source_instance_id = $1 AND delivery_id = $2',
      [input.receipt.sourceInstanceId, input.receipt.deliveryId]
    );
    const prior = found.rows[0];
    if (!prior) throw new Error(`Source receipt id '${input.receipt.id}' already exists`);
    if (prior.content_digest !== input.receipt.contentDigest)
      throw new SourceReceiptDigestConflictError(
        'Delivery identity was reused with different verified content'
      );
    return { receiptId: prior.id, replay: true };
  }
  const startIds = newStartIds(input);
  const recorded = resolve === undefined ? input : await resolve(input, startIds);
  if (recorded.outcome !== input.outcome || recorded.reason !== input.reason)
    await query('UPDATE remote_agent_start_receipts SET outcome = $2, reason = $3 WHERE id = $1', [
      input.receipt.id,
      recorded.outcome,
      recorded.reason ?? null,
    ]);
  const projectId: ProjectIdOf = async bindingId =>
    projects?.get(bindingId)?.id ??
    (await projectWithoutFolder(query, recorded.receipt, bindingId));
  await insertStarts(query, recorded, startIds, projectId);
  await insertEvaluatedBindings(query, recorded, startIds, projectId);
  await closeRefusalsReplacedByStart(query, recorded.receipt.id);
  await keepRefusedMessage(query, recorded, keep);
  return { receiptId: recorded.receipt.id, replay: false };
}

/**
 * An id for the start of each of a receipt's bindings, which it keeps until its run ends. Made
 * before its wakes are resolved: a refused one is recorded on the run that waits, by this id.
 */
function newStartIds({ bindings, evaluatedBindings = [] }: SourceReceiptAcceptance): StartIds {
  const ids = new Map(
    [...bindings, ...evaluatedBindings].map(({ bindingId }) => [bindingId, randomUUID()])
  );
  return bindingId => {
    const id = ids.get(bindingId);
    if (id === undefined) throw new Error(`Binding '${bindingId}' is not one of this receipt's`);
    return id;
  };
}

/** Keep the message an acceptance is of, when it has one and a binding needs it to start. */
async function keepRefusedMessage(
  query: Query,
  { receipt, evaluatedBindings = [] }: SourceReceiptAcceptance,
  message: KeptSourceMessage | undefined
): Promise<void> {
  if (message !== undefined && evaluatedBindings.some(rejectedBySource))
    await keepMessage(query, receipt.id, message);
}

/** The project a binding's start is recorded in, by binding id; null when nothing gives one. */
type ProjectIdOf = (bindingId: string) => Promise<string | null>;

/** A claimed receipt's starts, one row each. */
async function insertStarts(
  query: Query,
  recorded: SourceReceiptAcceptance,
  startIds: StartIds,
  projectId: ProjectIdOf
): Promise<void> {
  for (const binding of recorded.bindings) {
    await query(
      `INSERT INTO remote_agent_start_receipt_bindings
       (receipt_id,binding_id,binding_revision,host_id,intent,event_input_names,checkout_from,checkout_pr,item_key,start_limit,grants_limit,start_overrides,start_id,codebase_id,preparation_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'pending')`,
      [
        recorded.receipt.id,
        binding.bindingId,
        binding.bindingRevision,
        binding.hostId,
        ...storableIntent(binding),
        binding.itemKey ?? null,
        binding.limit ? JSON.stringify(binding.limit) : null,
        binding.grants ?? null,
        binding.startOverrides ? JSON.stringify(binding.startOverrides) : null,
        startIds(binding.bindingId),
        await projectId(binding.bindingId),
      ]
    );
  }
}

/** A claimed receipt's bindings that start nothing, one row each: refused, or matched nothing. */
async function insertEvaluatedBindings(
  query: Query,
  recorded: SourceReceiptAcceptance,
  startIds: StartIds,
  projectId: ProjectIdOf
): Promise<void> {
  for (const evaluated of recorded.evaluatedBindings ?? []) {
    const refusal = evaluatedRefusal(evaluated, recorded.route);
    await query(
      `INSERT INTO remote_agent_start_receipt_bindings
       (receipt_id,binding_id,binding_revision,host_id,intent,preparation_status,preparation_error,refusal,item_key,event_input_names,start_limit,grants_limit,start_id,codebase_id)
       VALUES ($1,$2,$3,NULL,$8,$4,$5,$6,$7,$9,$10,$11,$12,$13)`,
      [
        recorded.receipt.id,
        evaluated.bindingId,
        evaluated.bindingRevision,
        evaluated.status,
        evaluated.reason,
        refusal,
        evaluated.itemKey ?? null,
        evaluated.intent === undefined ? null : storableIntent(evaluated.intent)[0],
        recordedInputNames(evaluated.intent),
        // Kept as a start's are, so a retry admits it under its binding's limit and grant.
        evaluated.intent?.limit ? JSON.stringify(evaluated.intent.limit) : null,
        evaluated.intent?.grants ?? null,
        // One that matched nothing made no start.
        evaluated.status === 'rejected' ? startIds(evaluated.bindingId) : null,
        await projectId(evaluated.bindingId),
      ]
    );
    await recordRefusalRunsSeen(query, {
      receiptId: recorded.receipt.id,
      bindingId: evaluated.bindingId,
    });
  }
}

/**
 * The project of a start whose folder was not read, since git never runs inside the write of a
 * run's end, or gave none: for a retry the one recorded with the start it retries, else that of
 * the run that caused it, whose bindings match only in its own project.
 */
async function projectWithoutFolder(
  query: Query,
  { retries, sourceActor }: SourceReceiptAcceptance['receipt'],
  bindingId: string
): Promise<string | null> {
  if (retries !== undefined) {
    const retried = await query<{ codebase_id: string | null }>(
      'SELECT codebase_id FROM remote_agent_start_receipt_bindings WHERE receipt_id = $1 AND binding_id = $2',
      [retries, bindingId]
    );
    const recorded = retried.rows[0]?.codebase_id ?? null;
    if (recorded !== null) return recorded;
  }
  const runId = causingRun(sourceActor);
  if (runId === undefined) return null;
  const run = await query<{ codebase_id: string | null }>(
    'SELECT codebase_id FROM remote_agent_workflow_runs WHERE id = $1',
    [runId]
  );
  return run.rows[0]?.codebase_id ?? null;
}

/**
 * The names of the inputs a refused binding mapped before it was refused, recorded even when
 * there are none, so a retry reads that its inputs were frozen (`refusedAcceptance`). An older
 * binary reads the inputs where it always did: merged into `launch.inputs`.
 */
function recordedInputNames(intent: ResourceStartBindingIntent | undefined): string | null {
  const inputs = intent?.eventInputs;
  return inputs === undefined ? null : JSON.stringify(Object.keys(inputs));
}

type EvaluatedBinding = NonNullable<SourceReceiptAcceptance['evaluatedBindings']>[number];

/**
 * Whether an evaluated binding was rejected before a start was recorded, by its source or by its
 * wake's resolution, which only the event itself can start: one the hand-off refused says so.
 */
const rejectedBySource = ({ status, refused }: EvaluatedBinding): boolean =>
  status === 'rejected' && refused === undefined;

/**
 * The stored refusal of an evaluated binding. An unmatched binding was not refused; a
 * rejection is the hand-off's, with the binding's own report when it cannot start, or a wake's
 * refused while it mapped, with its `wake` route. Any other was made before a start was
 * recorded, by the source while mapping the event or by the wake's resolution here
 * (`rejected_by_source`): only the event coming back starts it, so it records the route its
 * source named for that (`refusalRedelivers`), the `fault` its source named, which lists it in
 * attention when it is on no item (`messageEntryKey`), and the reason as `problem`, masked and cut
 * (`storedProblem`), so attention shows what to fix. `preparation_error` keeps it whole for
 * `start inspect` and older binaries.
 */
function evaluatedRefusal(
  evaluated: EvaluatedBinding,
  route: SourceReceiptAcceptance['route']
): string | null {
  if (rejectedBySource(evaluated))
    return storedBindingRefusal('rejected_by_source', {
      ...(route === undefined ? {} : { route }),
      ...(evaluated.fault === undefined ? {} : { fault: evaluated.fault }),
      problem: storedProblem(evaluated.reason),
    });
  if (evaluated.status !== 'rejected' || evaluated.refused === undefined) return null;
  const { workflow: _workflow, reason, ...detail } = evaluated.refused;
  return storedBindingRefusal(reason, detail);
}

/**
 * Older binaries parse the `intent` column strictly, so it keeps their shape. Event
 * inputs are merged into `launch.inputs` (an older binary passes them through, as it
 * always did) and their names go to `event_input_names`. A checkout hand-off goes to
 * `checkout_from`; `launch.isolation` already names its branch, so an older binary starts
 * the stage on that branch without the commit pin or a read-only copy. The pull request a
 * `checkout: pr-head` binding starts on goes to `checkout_pr`; an older binary that prepares
 * such a receipt starts the stage from the base branch instead. The binding's item
 * key goes to its own `item_key` column, and a start limit and the limit it grants to
 * `start_limit` and `grants_limit`; an older binary admits such a start without counting
 * it. A fire's or a restart's `startOverrides` go to `start_overrides`, so an older binary runs the start
 * on the config it would have chosen; `readStoredIntent` reverses them.
 */
export function storableIntent(
  binding: ResourceStartBindingIntent
): [string, string | null, string | null, string | null] {
  // A wake is resolved before a binding is written (`resolveWakes`); none is ever stored.
  const {
    event: { eventInputs, checkoutFrom, checkoutPr },
    rest,
  } = splitEventDerived(binding);
  const {
    itemKey: _itemKey,
    wake: _wake,
    limit: _limit,
    grants: _grants,
    startOverrides: _startOverrides,
    ...intent
  } = rest;
  const handoff = checkoutFrom ? JSON.stringify(checkoutFrom) : null;
  const pr = checkoutPr ? JSON.stringify(checkoutPr) : null;
  if (!eventInputs || Object.keys(eventInputs).length === 0)
    return [JSON.stringify(intent), null, handoff, pr];
  return [
    JSON.stringify({
      ...intent,
      launch: { ...intent.launch, inputs: { ...intent.launch.inputs, ...eventInputs } },
    }),
    JSON.stringify(Object.keys(eventInputs)),
    handoff,
    pr,
  ];
}
