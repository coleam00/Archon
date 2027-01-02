import { splitAttentionRead } from '@archon/workflows/schemas/attention-degraded';
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import * as codebaseDb from '@archon/core/db/codebases';
import * as workflowDb from '@archon/core/db/workflows';
import {
  type ProjectTargetRefusal,
  resolveTargetProject,
} from '@archon/core/operations/run-target';
import { UserLookupFailedError } from '@archon/core/operations/run-authorization';
import {
  answerRefusalReason,
  mayAnswer,
  type AnswerPermissionDeps,
} from '@archon/core/operations/attention-items';
import { countAttentionQueue } from '@archon/workflows/attention-counts';
import {
  readAttentionList,
  heldRunOf,
  isHeldByRun,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import {
  parseAttentionQueueRequest,
  type AttentionQueueScope,
} from '@archon/workflows/attention-query';
import { attentionItemWithoutRunLines, stalledLines } from '@archon/workflows/attention-text';
import { ownerElsewhereLines } from '@archon/workflows/owner-elsewhere-text';
import { attentionWatchReader } from '@archon/workflows/attention-needs';
import type { AttentionStreamLine } from '@archon/workflows/attention-watch';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import { WorkflowEventCursorError, workflowEventCursor } from '@archon/workflows/store';
import { checkedSSEWriter } from '../adapters/web/sse-writer';
import { resolveRunActor } from './api-request-auth';
import {
  apiError,
  getLog,
  getValidatedQuery,
  jsonError,
  openApiRouteRegistrar,
  projectAmbiguousErrorSchema,
  refuseProject,
  unknownProjectErrorSchema,
} from './api-route-kit';
import { errorSchema } from './schemas/common.schemas';
import { withLoadRefusal } from '@archon/workflows/captured-workflow-load';
import { toApiDashboardWorkflowRun } from './api-serializers';
import {
  attentionQueueCountsResponseSchema,
  attentionQueueQuerySchema,
  attentionStreamLineResponseSchema,
  attentionStreamQuerySchema,
  runsNeedingAttentionResponseSchema,
} from './schemas/workflow.schemas';

const getRunsNeedingAttentionRoute = createRoute({
  method: 'get',
  path: '/api/runs/attention',
  tags: ['Workflows'],
  summary: 'List or count the attention queue',
  request: { query: attentionQueueQuerySchema },
  responses: {
    200: {
      content: {
        'application/json': {
          schema: z.union([runsNeedingAttentionResponseSchema, attentionQueueCountsResponseSchema]),
        },
      },
      description: 'The items in scope, or their counts when countBy is given',
    },
    400: {
      content: {
        'application/json': { schema: z.union([projectAmbiguousErrorSchema, errorSchema]) },
      },
      description: 'Bad request, or a project name several projects share (`refusal.candidates`)',
    },
    404: {
      content: { 'application/json': { schema: unknownProjectErrorSchema } },
      description: 'No project matches `project`',
    },
    500: jsonError('Server error'),
    503: jsonError('The caller could not be looked up'),
  },
});

const getAttentionStreamRoute = createRoute({
  method: 'get',
  path: '/api/runs/attention/stream',
  tags: ['Workflows'],
  summary: 'Stream the attention queue as server-sent events',
  request: {
    query: attentionStreamQuerySchema,
    headers: z.object({ 'last-event-id': z.string().min(1).optional() }),
  },
  responses: {
    200: {
      content: { 'text/event-stream': { schema: attentionStreamLineResponseSchema } },
      description:
        'One event per attention stream line: data is the line as JSON, id is a cursor Last-Event-ID resumes from',
    },
    400: {
      content: {
        'application/json': { schema: z.union([projectAmbiguousErrorSchema, errorSchema]) },
      },
      description: 'Bad request, or a project name several projects share (`refusal.candidates`)',
    },
    404: {
      content: { 'application/json': { schema: unknownProjectErrorSchema } },
      description: 'No project matches `project`',
    },
    500: jsonError('Server error'),
  },
});

/** The attention queue's paths: what an operator token reaches here on a web-login install. */
export const RUN_ATTENTION_PATHS = [
  getRunsNeedingAttentionRoute.path,
  getAttentionStreamRoute.path,
] as const;

/** The list and stream routes' query as a request; throws when the request does not fit. */
function attentionHttpRequest(
  query: z.infer<typeof attentionQueueQuerySchema>
): ReturnType<typeof parseAttentionQueueRequest> {
  const label = query.label ?? [];
  // This route counts the items open now, which have no answerer; that count reads
  // started waits from events and is the CLI's `--count-by answerer --since`.
  if (query.countBy === 'answerer')
    throw new Error("countBy must be 'project' or 'label:<key>', got 'answerer'");
  return parseAttentionQueueRequest({
    ...query,
    all: query.all === 'true',
    labels: typeof label === 'string' ? [label] : label,
  });
}

/**
 * The scope `project` names, or the refusal the operations give for it. Reading the codebases
 * can throw: a server error, not a refusal.
 */
async function attentionScopeOf(
  project: string | undefined
): Promise<{ scope: AttentionQueueScope } | { refusal: ProjectTargetRefusal }> {
  if (project === undefined) return { scope: { kind: 'all' } };
  const resolved = await resolveTargetProject(codebaseDb, project);
  return resolved.ok
    ? { scope: { kind: 'project', project: resolved.project } }
    : { refusal: resolved.refusal };
}

/**
 * The SSE `id` for each stream line, in order. An id is the cursor of the last event
 * whose lines were all sent, never the current line's: one feed event can produce
 * several lines at one cursor (`resolved` then `terminal`), and resuming after that
 * cursor skips them all, so a client that dropped between them would lose the rest.
 * Undefined means no `id` field, so the client keeps the id it last received.
 */
export function attentionSseIds(): (line: AttentionStreamLine) => string | undefined {
  let committed: string | undefined;
  let pending: string | undefined;
  return line => {
    if (line.type === 'error') return undefined;
    // Stamped with the position before the delivery in progress, so they say nothing
    // about which events are complete. A reconnect re-arms what they report.
    if (line.type === 'owner_lost' || line.type === 'degraded') return committed;
    // These follow every line at or before their cursor.
    if (line.type === 'ready' || line.type === 'bookmark' || line.type === 'reading') {
      committed = line.cursor;
      pending = undefined;
      return committed;
    }
    if (pending !== undefined && pending !== line.cursor) committed = pending;
    pending = line.cursor;
    return committed;
  };
}

/**
 * GET /api/runs/attention/stream - The attention queue over SSE: the open set, `ready`,
 * then every change, each line as `--watch --protocol --json` writes it; `level=quiet`
 * sends only the lines `--watch` writes by default, and `level=notices` the lines
 * `--watch --notices` writes. `watchAttention` is the
 * engine watcher `--watch` uses. Read-only, so like the list route it needs only the
 * `/api/*` access gate.
 */
export function registerAttentionStreamRoute(
  app: OpenAPIHono,
  watchAttention: IWorkflowEngine['watchAttention']
): void {
  openApiRouteRegistrar(app)(getAttentionStreamRoute, async c => {
    const query = getValidatedQuery(c, attentionStreamQuerySchema);
    let request: ReturnType<typeof attentionHttpRequest>;
    try {
      request = attentionHttpRequest(query);
    } catch (invalid) {
      return apiError(c, 400, (invalid as Error).message);
    }
    let scoped: Awaited<ReturnType<typeof attentionScopeOf>>;
    try {
      scoped = await attentionScopeOf(query.project);
    } catch (error) {
      getLog().error({ err: error }, 'api.attention_stream_start_failed');
      return apiError(c, 500, 'Failed to open the attention stream');
    }
    if ('refusal' in scoped) return refuseProject(c, scoped.refusal);
    const { scope } = scoped;
    const level = query.level ?? 'protocol';
    const lastEventId = c.req.header('last-event-id');
    const after = lastEventId === undefined ? undefined : workflowEventCursor(lastEventId);

    return streamSSE(c, async stream => {
      const writer = checkedSSEWriter(stream);
      const idOf = attentionSseIds();
      let end!: () => void;
      const ended = new Promise<void>(resolve => {
        end = resolve;
      });
      stream.onAbort(end);
      const read = attentionWatchReader(level, { resumed: after !== undefined });
      const listener = async (unclassified: AttentionStreamLine): Promise<void> => {
        const line = read(unclassified);
        if (line === undefined) return;
        const id = idOf(line);
        try {
          await writer.writeSSE({
            data: JSON.stringify(line),
            ...(id === undefined ? {} : { id }),
          });
        } catch (error) {
          end();
          throw error;
        }
        if (line.type === 'error') end();
      };

      let watch: Awaited<ReturnType<typeof watchAttention>>;
      try {
        watch = await watchAttention(listener, {
          scope,
          labels: request.labels,
          ...(after === undefined ? {} : { after }),
        });
      } catch (error) {
        if (error instanceof WorkflowEventCursorError) {
          // A failed write means the client already left.
          await listener({ type: 'error', error: 'cursor_invalid' }).catch(() => undefined);
          return;
        }
        // A client gone during the snapshot rejects startup; nothing is left to tell.
        if (!writer.closed) getLog().error({ err: error }, 'api.attention_stream_start_failed');
        return;
      }
      try {
        await ended;
      } finally {
        await watch.close();
      }
    });
  });
}

/** What the list reads: the attention queue, and the answer permission it reports per item. */
export type RunAttentionRouteDeps = AnswerPermissionDeps & { queue: AttentionQueueSource };

function runAttentionListError(c: Context, error: unknown): Response {
  // Computing answer refusals needs the caller; an unavailable lookup is a 503.
  const lookupFailed = error instanceof UserLookupFailedError;
  getLog().error({ err: lookupFailed ? error.cause : error }, 'list_runs_needing_attention_failed');
  return lookupFailed
    ? apiError(c, 503, error.message)
    : apiError(c, 500, 'Failed to list runs needing attention');
}

/**
 * The attention queue's list route. `attention` is the queue and answer rule the attention
 * operations use, so a listed item's `answerRefusals` say what an answer through them would.
 */
export function registerRunAttentionRoutes(
  app: OpenAPIHono,
  attention: RunAttentionRouteDeps
): void {
  const registerOpenApiRoute = openApiRouteRegistrar(app);
  const attentionQueue = attention.queue;

  // GET /api/runs/attention - The attention queue. A server has no working directory, so
  // without `project` the scope is the whole install.
  registerOpenApiRoute(getRunsNeedingAttentionRoute, async c => {
    try {
      const query = getValidatedQuery(c, attentionQueueQuerySchema);
      let request: ReturnType<typeof attentionHttpRequest>;
      try {
        request = attentionHttpRequest(query);
      } catch (invalid) {
        return apiError(c, 400, (invalid as Error).message);
      }
      const scoped = await attentionScopeOf(query.project);
      if ('refusal' in scoped) return refuseProject(c, scoped.refusal);
      const { scope } = scoped;
      // One read backs both the items and the console's dashboard rows for the same runs:
      // the queue builds the items from the rows read here.
      const rows = await workflowDb.listAttentionQueueRows();
      const { labels, order, countBy } = request;
      const { items: selected, degraded } = await readAttentionList(
        attentionQueue,
        { scope, labels, order },
        rows
      );
      const reports = degraded.length === 0 ? {} : { degraded };
      if (countBy !== undefined)
        return c.json({
          counts: countAttentionQueue(selected, { scope, labels, countBy }),
          ...reports,
        });
      // A run whose owner is gone has nothing to answer: its item is all there is to show.
      const ids = new Set(
        selected.flatMap(item => (item.kind === 'owner_lost' ? [] : (heldRunOf(item)?.id ?? [])))
      );
      // A stalled run's row is running, not a pause to answer: the console shows it by its
      // lines, or as `owner_lost` once its owner is gone.
      const runs = splitAttentionRead(rows).values.filter(
        run => run.status === 'paused' && ids.has(run.id)
      );
      const actor = await resolveRunActor(c);
      const answerRefusals: Record<string, string> = {};
      for (const item of selected) {
        // The rule every answer meets: a kind that takes no answer, then the run's permission.
        const reason = answerRefusalReason(await mayAnswer(attention, item, actor));
        if (reason !== undefined) answerRefusals[item.ref] = reason;
      }
      // The CLI's own text for a stall, a sub-run on another host and what no run holds, so every surface says the same thing.
      const lines: Record<string, string[]> = {};
      for (const item of selected)
        if (item.kind === 'stalled') lines[item.ref] = stalledLines(item);
        else if (item.kind === 'owner_elsewhere') lines[item.ref] = ownerElsewhereLines(item);
        else if (!isHeldByRun(item)) lines[item.ref] = attentionItemWithoutRunLines(item);
      // A row is a paused run, and only a running run has an owner to observe.
      return c.json({
        runs: (await Promise.all(runs.map(withLoadRefusal))).map(run =>
          toApiDashboardWorkflowRun(run, null, null)
        ),
        items: selected,
        answerRefusals,
        lines,
        ...reports,
      });
    } catch (error) {
      return runAttentionListError(c, error);
    }
  });
}
