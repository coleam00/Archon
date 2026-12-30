import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ONLY_SKIPPED_INPUT } from './should-run-test-suite';

/**
 * Decides the `Test Suite` aggregate check in `.github/workflows/test.yml` from the results of
 * the jobs it needs. A gate that reads only this check has to be able to trust it, so every
 * needed job is judged, including when the `changes` decision skips the gated jobs (a prose-only
 * pull request):
 *   - a job gated on `changes` outputs may be `skipped` only when every one of them is "false";
 *   - every other job, including the ones that run for every event, must be `success`;
 *   - `failure`, `cancelled` and any unexpected `skipped` fail the check.
 *
 * Which jobs are gated, and on which output, is read from the workflow file itself, so a new job
 * cannot be judged by a stale list. A job is gated on outputs `k1`, `k2`, ... when its `if` is
 * `STAGE_RULE` and then exactly `needs.changes.outputs.<k1> == 'true'`, or several of those joined
 * by ` || ` in parentheses; every output that gates a job must be "true" or "false". A job whose
 * `if` is `STATIC_RULE` starts beside `changes` and is gated on `run-static`. Any other `if` leaves
 * the job ungated, so it must succeed.
 *
 * On a pull request a failed job keeps the later stages from starting. Their jobs are then
 * reported as not run, apart from the failure that stopped them.
 */

const WORKFLOW = resolve(import.meta.dir, '../.github/workflows/test.yml');
const AGGREGATE_JOB = 'test-suite';
const DECISION_JOB = 'changes';

/** How every staged job's `if` in the workflow begins; the workflow says why it reads so. */
const STAGE_RULE = "!cancelled() && (github.event_name != 'pull_request' || !failure()) && ";

/** The `if` of `static`, which reads the input of a call itself instead of waiting for `changes`. */
const STATIC_RULE = `\${{ !github.event.pull_request.draft && !inputs.${ONLY_SKIPPED_INPUT} }}`;
const STATIC_OUTPUT = 'run-static';

/** One entry of the Actions `needs` context. */
export interface NeedResult {
  result: string;
  outputs?: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The outputs that gate a job, from its `if`; undefined when that is neither `STATIC_RULE` nor
 * `STAGE_RULE` and a gate. `outputOf` maps each term a gate may hold to its output.
 */
function gateOutputs(
  condition: unknown,
  outputOf: ReadonlyMap<string, string>
): readonly string[] | undefined {
  if (condition === STATIC_RULE) return [STATIC_OUTPUT];
  if (typeof condition !== 'string') return undefined;
  const expression = /^\$\{\{ (.+) \}\}$/.exec(condition)?.[1];
  if (!expression?.startsWith(STAGE_RULE)) return undefined;
  const outputs = expression
    .slice(STAGE_RULE.length)
    .replace(/^\((.+)\)$/, '$1')
    .split(' || ')
    .map(term => outputOf.get(term));
  return outputs.every(output => output !== undefined) ? outputs : undefined;
}

/** Each job the aggregate needs that runs only when a `changes` output says so, to those outputs. */
export function jobGates(workflowYaml: string): Map<string, readonly string[]> {
  const parsed: unknown = Bun.YAML.parse(workflowYaml);
  const jobs = isRecord(parsed) && isRecord(parsed.jobs) ? parsed.jobs : {};
  const aggregate = jobs[AGGREGATE_JOB];
  const needs = isRecord(aggregate) ? aggregate.needs : undefined;
  if (!Array.isArray(needs)) throw new Error(`${AGGREGATE_JOB} has no needs list`);
  const decisionJob = jobs[DECISION_JOB];
  const outputs = isRecord(decisionJob) && isRecord(decisionJob.outputs) ? decisionJob.outputs : {};
  const outputOf = new Map(
    Object.keys(outputs).map(key => [`needs.${DECISION_JOB}.outputs.${key} == 'true'`, key])
  );
  const gates = new Map<string, readonly string[]>();
  for (const id of needs) {
    const job = typeof id === 'string' ? jobs[id] : undefined;
    const gate = isRecord(job) ? gateOutputs(job.if, outputOf) : undefined;
    if (gate !== undefined) gates.set(id, gate);
  }
  return gates;
}

/** The reasons the aggregate fails; empty when every needed job finished acceptably. */
export function testSuiteFailures(
  needs: Record<string, NeedResult>,
  gates: ReadonlyMap<string, readonly string[]>
): string[] {
  const decision = needs[DECISION_JOB];
  if (decision === undefined) return [`${DECISION_JOB} is not among the needed jobs`];
  const undecided = [...new Set([...gates.values()].flat())].flatMap(output => {
    const value = decision.outputs?.[output];
    return decision.result === 'success' && (value === 'true' || value === 'false')
      ? []
      : [`${DECISION_JOB} finished with ${decision.result} and ${output}=${String(value)}`];
  });
  if (undecided.length > 0) return undecided;

  const stopped = Object.values(needs).some(({ result }) => result === 'failure');
  return Object.entries(needs).flatMap(([job, { result }]) => {
    if (job === DECISION_JOB || result === 'success') return [];
    const gate = gates.get(job);
    if (
      result === 'skipped' &&
      gate?.every(output => decision.outputs?.[output] === 'false') === true
    ) {
      return [];
    }
    return result === 'skipped' && gate !== undefined && stopped
      ? [`${job} did not run: a job before it failed`]
      : [`${job} finished with ${result}`];
  });
}

/** Reads the `needs` context the workflow passes as JSON in `NEEDS`. */
function main(): void {
  const raw = process.env.NEEDS;
  if (!raw) throw new Error('NEEDS must be set to the JSON of the needs context');
  const needs = JSON.parse(raw) as Record<string, NeedResult>;
  const failures = testSuiteFailures(needs, jobGates(readFileSync(WORKFLOW, 'utf8')));
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
    return;
  }
  const skipped = Object.keys(needs).filter(job => needs[job].result === 'skipped');
  console.log(
    `Every test-suite job finished as expected. Not run: ${skipped.join(', ') || 'none'}.`
  );
}

if (import.meta.main) main();
