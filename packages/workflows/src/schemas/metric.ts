/**
 * Metric records: the shape a node returns under its reserved top-level `metrics`
 * output key, and the report `queryMetrics` aggregates them into.
 *
 * Records are strict so they cannot carry free text beyond a bounded subject and
 * instrument: no credentials, prompt contents or user messages. A record's dimensions sit
 * beside the records, under `metric_dimensions`, so a binary that reads records strictly
 * still reads every record a newer one writes.
 */
import { z } from 'zod';
import { RUN_ID_PATTERN } from '@archon/paths/archon-paths';
import { isoTime } from '@archon/provider-contract/iso-time';

export const metricNameSchema = z
  .string()
  .max(128)
  .regex(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/, 'must be dot-separated lowercase segments of [a-z0-9_]');

export const metricUnitSchema = z
  .string()
  .regex(/^[a-z0-9_%/.-]{1,32}$/, 'must be 1-32 characters of [a-z0-9_%/.-]');

const runIdSchema = z.string().regex(RUN_ID_PATTERN, 'must be a run id');

const DIMENSION_KEY_RULE =
  'must be a lowercase letter, then up to 31 lowercase letters, digits or underscores';

export const metricDimensionKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,31}$/, DIMENSION_KEY_RULE);

const metricDimensionValueSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.:@/-]{1,64}$/, 'must be 1-64 characters of [A-Za-z0-9_.:@/-]');

const MAX_DIMENSIONS = 8;

const offsetTimeSchema = isoTime({ offset: true });

/**
 * An ISO time with an offset. Published as `format: date-time` (RFC 3339, which requires
 * the offset) rather than as zod's generated pattern, which no provider needs to see.
 */
const isoTimeSchema = z
  .string()
  .refine(value => offsetTimeSchema.safeParse(value).success, 'must be an ISO time with an offset')
  .meta({ format: 'date-time' });

const recordFields = {
  name: metricNameSchema,
  unit: metricUnitSchema,
  subject: z.string().max(256).nullable(),
  /** When the outcome happened; defaults to the node's completion time. */
  at: isoTimeSchema.optional(),
  /** The runs that produced the outcome; without it, the run that returned the record. */
  runs: z
    .array(runIdSchema)
    .min(1)
    .max(20)
    .refine(ids => new Set(ids).size === ids.length, 'must not repeat a run id')
    .optional(),
  /** Author-declared identity of the measuring code, for example a judge's hash. */
  instrument: z
    .string()
    .regex(/^[A-Za-z0-9_.:@/-]{1,128}$/, 'must be 1-128 characters of [A-Za-z0-9_.:@/-]')
    .optional(),
  /** The node that did the measuring; the models that ran it are part of the instrument. */
  instrument_node: z.string().min(1).max(255).optional(),
};

const countFields = { ...recordFields, kind: z.literal('count'), value: z.number().nonnegative() };
const scoreFields = {
  ...recordFields,
  kind: z.literal('score'),
  value: z.number(),
  /** The metric this score calibrates. */
  calibrates: metricNameSchema.optional(),
};

/** What a node may return: strict, so a record carries nothing the fields do not bound. */
export const metricRecordSchema = z.discriminatedUnion('kind', [
  z.strictObject(countFields),
  z.strictObject(scoreFields),
]);
export type MetricRecord = z.infer<typeof metricRecordSchema>;

/**
 * How a stored record is read: the same fields, with keys it does not know stripped. Only a
 * newer binary's strict write can store such a key, so a later field never makes an older
 * reader refuse the record.
 */
export const storedMetricRecordSchema = z.discriminatedUnion('kind', [
  z.object(countFields),
  z.object(scoreFields),
]);

/**
 * Named values a query can split a record's name by, such as `{ route: 'plan' }`. Not part
 * of the name's definition or of a record's identity.
 */
const metricDimensionsSchema = z.preprocess(
  (input, context) => {
    // zod drops a `__proto__` key without a word, so it never reaches the key pattern.
    if (typeof input === 'object' && input !== null && Object.hasOwn(input, '__proto__')) {
      context.issues.push({
        code: 'custom',
        input,
        path: ['__proto__'],
        message: DIMENSION_KEY_RULE,
      });
    }
    return input;
  },
  z
    .record(metricDimensionKeySchema, metricDimensionValueSchema)
    .refine(
      dimensions => Object.keys(dimensions).length <= MAX_DIMENSIONS,
      `must hold at most ${String(MAX_DIMENSIONS)} dimensions`
    )
    .meta({ maxProperties: MAX_DIMENSIONS })
);
export type MetricDimensions = z.infer<typeof metricDimensionsSchema>;

/** `metric_dimensions`, when present, holds one entry per record, `{}` for none. */
const metricDimensionsListSchema = z.array(metricDimensionsSchema).optional();

const sameLength = (output: { metrics: unknown[]; metric_dimensions?: unknown[] }): boolean =>
  output.metric_dimensions === undefined ||
  output.metric_dimensions.length === output.metrics.length;

const DIMENSIONS_LENGTH = 'must hold one entry per record in metrics';

/**
 * The output shape a metric node returns: its records, and their dimensions by position.
 * Other top-level keys are the author's.
 */
export const metricOutputSchema = z
  .object({ metrics: z.array(metricRecordSchema), metric_dimensions: metricDimensionsListSchema })
  .refine(sameLength, { path: ['metric_dimensions'], message: DIMENSIONS_LENGTH });

/** How a stored output is read: the same rule over the stored records. */
export const storedMetricOutputSchema = z
  .object({
    metrics: z.array(storedMetricRecordSchema),
    metric_dimensions: metricDimensionsListSchema,
  })
  .refine(sameLength, { path: ['metric_dimensions'], message: DIMENSIONS_LENGTH });

const metricDefinitionSchema = z.object({
  kind: z.enum(['count', 'score']),
  unit: z.string(),
  calibrates: z.string().nullable(),
});
export type MetricDefinition = z.infer<typeof metricDefinitionSchema>;

const metricSourceFields = {
  run_id: z.string(),
  workflow_name: z.string(),
  node_id: z.string(),
  completed_at: z.string(),
};

export const metricRefusalSchema = z.discriminatedUnion('reason', [
  z.object({
    reason: z.literal('invalid'),
    ...metricSourceFields,
    errors: z.array(z.string()),
  }),
  z.object({
    reason: z.literal('definition_conflict'),
    ...metricSourceFields,
    name: z.string(),
    /** The name's definition, fixed by its earliest stored record. */
    definition: metricDefinitionSchema,
    offered: metricDefinitionSchema,
  }),
]);
export type MetricRefusal = z.infer<typeof metricRefusalSchema>;

const metricSeriesPointSchema = z.object({
  /** UTC day, `YYYY-MM-DD`. */
  day: z.string(),
  value: z.number(),
  n: z.number().int(),
});

/**
 * A two-sided 95% interval. `null` for a `count`, for fewer than two records, or for a
 * difference whose sides have no spread.
 */
const metricIntervalSchema = z.object({ low: z.number(), high: z.number() }).nullable();

/**
 * Spend of the distinct runs that produced a group's records. Every figure is a floor:
 * a run that recorded no cost or no tokens adds nothing to it and is counted instead.
 */
const metricCostSchema = z.object({
  /** Total USD of the runs that recorded a cost; `null` when none did. */
  usd: z.number().nullable(),
  /** Input and output tokens of the runs that recorded tokens; `null` when none did. */
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  /** Producing runs found. */
  runs: z.number().int(),
  runs_without_cost: z.number().int(),
  runs_without_tokens: z.number().int(),
  /**
   * Runs that recorded a cost although an AI step in them or in a run below them recorded
   * none, such as a Codex step in a run of Claude steps: their cost covers only some steps.
   */
  runs_partial_cost: z.number().int(),
  /** Named runs that no longer exist. */
  runs_missing: z.number().int(),
});
export type MetricCost = z.infer<typeof metricCostSchema>;

const metricCohortSchema = z.object({
  /** `null` when the cohort holds no record. */
  value: z.number().nullable(),
  n: z.number().int(),
  interval: metricIntervalSchema,
});
export type MetricCohort = z.infer<typeof metricCohortSchema>;

/**
 * Records split by when their producing runs started. Observational: anything else that
 * changed around the cut is mixed into the difference.
 */
const metricCompareSchema = z.object({
  /** The cut, as an ISO time. */
  at: z.string(),
  /** Records whose producing runs all started before the cut. */
  before: metricCohortSchema,
  /** Records whose producing runs all started at or after it. */
  after: metricCohortSchema,
  /** `after.value − before.value`; `null` when either cohort is empty. */
  delta: z.number().nullable(),
  /** Newcombe's interval for a rate, Welch's for other scores. */
  delta_interval: metricIntervalSchema,
  /** `delta_interval` excludes zero. */
  separated: z.boolean(),
  /** Records with producing runs on both sides of the cut, in neither cohort. */
  straddling: z.number().int(),
  /** Records with a named run that no longer exists, in neither cohort. */
  unattributed: z.number().int(),
});
export type MetricCompare = z.infer<typeof metricCompareSchema>;

/** The figures every group of a split reports. */
const metricGroupFields = {
  value: z.number(),
  n: z.number().int(),
  interval: metricIntervalSchema,
  cost: metricCostSchema,
  /**
   * `value` minus the value of every other labelled group combined (`model` or `value`,
   * never `mixed` or `none`); `null` without one.
   */
  delta_vs_rest: z.number().nullable(),
  /** Newcombe's interval for a rate, Welch's for other scores. */
  delta_interval_vs_rest: metricIntervalSchema,
  /** `delta_interval_vs_rest` excludes zero. */
  separated: z.boolean(),
};

const metricModelGroupFields = {
  ...metricGroupFields,
  /** The requested and the provider-reported models of the group's steps at the node. */
  requested_models: z.array(z.string()),
  resolved_models: z.array(z.string()),
};

const metricModelGroupSchema = z.discriminatedUnion('split', [
  /** Records whose producing runs ran the node on one model label. */
  z.object({ split: z.literal('model'), label: z.string(), ...metricModelGroupFields }),
  /** Records whose producing runs ran the node on more than one label. */
  z.object({ split: z.literal('mixed'), ...metricModelGroupFields }),
  /** Records whose producing runs never ran the node. */
  z.object({ split: z.literal('none'), ...metricModelGroupFields }),
]);
export type MetricModelGroup = z.infer<typeof metricModelGroupSchema>;

/**
 * Records split by the model label that ran one node in their producing runs and the runs
 * below them. Observational: each model ran the work it was routed, so a difference mixes
 * the model with the work.
 */
const metricByModelSchema = z.object({
  node: z.string(),
  /** Model groups by label, then `mixed`, then `none`; empty groups are left out. */
  groups: z.array(metricModelGroupSchema),
  /** Records with a named run that no longer exists, in no group. */
  unattributed: z.number().int(),
});
export type MetricByModel = z.infer<typeof metricByModelSchema>;

const metricDimensionGroupFields = {
  ...metricGroupFields,
  /** Present when the query also names a cut: the group's own cohorts. */
  compare: metricCompareSchema.optional(),
};

const metricDimensionGroupSchema = z.discriminatedUnion('split', [
  /** Records that carry the dimension with this value. */
  z.object({ split: z.literal('value'), label: z.string(), ...metricDimensionGroupFields }),
  /** Records that do not carry the dimension. */
  z.object({ split: z.literal('none'), ...metricDimensionGroupFields }),
]);
export type MetricDimensionGroup = z.infer<typeof metricDimensionGroupSchema>;

/**
 * Records split by the value they carry for one dimension. Observational: each value covers
 * different work, so a difference mixes the dimension with the work.
 */
const metricByDimensionSchema = z.object({
  key: z.string(),
  /** Value groups by label, then `none`; empty groups are left out. */
  groups: z.array(metricDimensionGroupSchema),
});
export type MetricByDimension = z.infer<typeof metricByDimensionSchema>;

const metricInstrumentReportSchema = z.object({
  instrument: z.string().nullable(),
  /**
   * The sorted model labels that ran the records' `instrument_node` in the run that returned
   * them and the runs below it; empty without one. Part of the instrument's identity.
   */
  measured_by: z.array(z.string()),
  /** The sum for a `count`, the mean for a `score`. */
  value: z.number(),
  /** Median for this instrument across the window, present for scores only. */
  median: z.number().optional(),
  n: z.number().int(),
  /** Wilson's interval when every value is 0 or 1, otherwise the t interval of the mean. */
  interval: metricIntervalSchema,
  cost: metricCostSchema,
  /** Present when the query names a cut and no dimension; a dimension split carries it per group. */
  compare: metricCompareSchema.optional(),
  /** Present when the query names a node to split by model. */
  by_model: metricByModelSchema.optional(),
  /** Present when the query names a dimension key to split by. */
  by_dimension: metricByDimensionSchema.optional(),
  latest: z.object({ value: z.number(), at: z.string(), subject: z.string().nullable() }),
  series: z.array(metricSeriesPointSchema),
});
export type MetricInstrumentReport = z.infer<typeof metricInstrumentReportSchema>;

const metricReportSchema = z.object({
  name: z.string(),
  ...metricDefinitionSchema.shape,
  /** The instrument and measured-by of the name's most recent record in the window. */
  headline_instrument: z.string().nullable(),
  headline_measured_by: z.array(z.string()),
  instruments: z.array(metricInstrumentReportSchema),
});
export type MetricReport = z.infer<typeof metricReportSchema>;

export const metricsReportSchema = z.object({
  /** The half-open window `[since, until)`, as ISO times. */
  window: z.object({ since: z.string(), until: z.string() }),
  metrics: z.array(metricReportSchema),
  refused: z.array(metricRefusalSchema),
});
export type MetricsReport = z.infer<typeof metricsReportSchema>;
