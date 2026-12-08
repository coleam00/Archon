import { matchesForgeOperationResponse } from './response-match';
import {
  forgeResponseSchema,
  mutationTarget,
  type ChecksState,
  type CheckObservation,
  type ChecksObservation,
  type ForgeError,
  type ForgeMutationFailure,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
  type RepoOverview,
} from './operations';

export interface ForgeReadConformanceCase {
  name: string;
  request: Extract<ForgeRequest, { op: 'checks.state' }>;
  expected: {
    revision: string;
    state: ChecksState;
    units: readonly (Pick<CheckObservation['unit'], 'kind' | 'id'> &
      Pick<CheckObservation, 'rerun'>)[];
    approvalPending?: ChecksObservation['approvalPending'];
  };
}

/** Run an adapter's controlled repository fixtures through its real operation boundary. */
export async function runForgeReadConformance(
  invoke: (request: ForgeRequest) => Promise<ForgeResponse>,
  cases: readonly ForgeReadConformanceCase[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const fixture of cases) {
    const parsed = forgeResponseSchema.safeParse(await invoke(fixture.request));
    if (!parsed.success || !parsed.data.ok || parsed.data.result.op !== 'checks.state') {
      failures.push(`${fixture.name}: no valid check observation`);
      continue;
    }
    const response = parsed.data;
    const value = parsed.data.result.value;
    if (
      response.operationId !== fixture.request.operationId ||
      value.ref.number !== fixture.request.ref.number ||
      value.ref.repo.host !== fixture.request.ref.repo.host ||
      value.ref.repo.path !== fixture.request.ref.repo.path ||
      value.revision !== fixture.expected.revision ||
      value.summary.state !== fixture.expected.state
    ) {
      failures.push(`${fixture.name}: correlation, target, revision or state differs`);
    }
    if (
      fixture.expected.approvalPending !== undefined &&
      value.approvalPending !== fixture.expected.approvalPending
    )
      failures.push(`${fixture.name}: approval evidence differs`);
    checkExpectedUnits(fixture, value, failures);
  }
  return failures;
}

function checkExpectedUnits(
  fixture: ForgeReadConformanceCase,
  value: ChecksObservation,
  failures: string[]
): void {
  for (const expected of fixture.expected.units) {
    if (
      expected.rerun !== undefined &&
      JSON.stringify(
        value.units.find(unit => unit.unit.kind === expected.kind && unit.unit.id === expected.id)
          ?.rerun
      ) !== JSON.stringify(expected.rerun)
    )
      failures.push(`${fixture.name}: rerun identity or attempt differs`);
  }
  const identities = value.units.map(unit => `${unit.unit.kind}:${unit.unit.id}`).sort();
  const expected = fixture.expected.units.map(unit => `${unit.kind}:${unit.id}`).sort();
  if (JSON.stringify(identities) !== JSON.stringify(expected))
    failures.push(`${fixture.name}: enumerated unit identities differ`);
}

export interface ForgeMutationConformanceCase {
  name: string;
  request: ForgeMutationRequest;
  expectedOutcome: 'applied' | ForgeMutationFailure['outcome'];
  /**
   * The error a failed answer must carry after validation: its `kind`, and its `retryAt`
   * exactly, absent included. A rate-limit fixture that knows when the limit ends names it.
   */
  expectedError?: Pick<ForgeError, 'kind' | 'retryAt'>;
}

/**
 * Run an adapter's controlled mutation fixtures through its real operation
 * boundary. The fixture owns the remote state; this runner checks only that the
 * public evidence answers the request and names the outcome the fixture set up.
 */
export async function runForgeMutationConformance(
  invoke: (request: ForgeMutationRequest) => Promise<ForgeResponse>,
  metadata: PluginMetadata,
  cases: readonly ForgeMutationConformanceCase[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const fixture of cases) {
    const target = mutationTarget(fixture.request);
    const host = 'repo' in target ? target.repo.host : target.host;
    const parsed = forgeResponseSchema.safeParse(await invoke(fixture.request));
    if (
      !parsed.success ||
      parsed.data.operationId !== fixture.request.operationId ||
      !matchesForgeOperationResponse(fixture.request, parsed.data, metadata, host)
    ) {
      failures.push(`${fixture.name}: invalid mutation correlation, target or read-back evidence`);
      continue;
    }
    const outcome = parsed.data.ok ? 'applied' : parsed.data.mutation?.outcome;
    if (outcome !== fixture.expectedOutcome)
      failures.push(
        `${fixture.name}: expected ${fixture.expectedOutcome}, received ${String(outcome)}`
      );
    const errorFailure = expectedErrorFailure(fixture, parsed.data);
    if (errorFailure) failures.push(errorFailure);
  }
  return failures;
}

/** Why a case's response does not carry the error kind and reset the case expects, if it does not. */
function expectedErrorFailure(
  fixture: ForgeMutationConformanceCase,
  response: ForgeResponse
): string | undefined {
  const expected = fixture.expectedError;
  const error = response.ok ? undefined : response.error;
  if (!expected || (error?.kind === expected.kind && error.retryAt === expected.retryAt))
    return undefined;
  return `${fixture.name}: expected error ${expected.kind} until ${String(expected.retryAt)}, received ${String(error?.kind)} until ${String(error?.retryAt)}`;
}

type OverviewStat = keyof RepoOverview['stats'];

/**
 * What the fixture's repository holds: the count of each stat it reports, the stats it
 * does not have, and each list's item numbers in order (`undefined` for a list it does
 * not report).
 */
export interface ForgeOverviewConformanceCase {
  name: string;
  request: Extract<ForgeRequest, { op: 'repo.overview' }>;
  expected: {
    counts: Partial<Record<OverviewStat, number>>;
    absent: readonly OverviewStat[];
    pullRequests: readonly number[] | undefined;
    issues: readonly number[] | undefined;
  };
}

/**
 * Run an adapter's controlled repository fixtures through `repo.overview`. A stat the
 * fixture lists as absent must be missing from the answer, never present as zero.
 */
export async function runForgeOverviewConformance(
  invoke: (request: ForgeRequest) => Promise<ForgeResponse>,
  metadata: PluginMetadata,
  cases: readonly ForgeOverviewConformanceCase[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const fixture of cases) {
    const { request } = fixture;
    const parsed = forgeResponseSchema.safeParse(await invoke(request));
    if (
      !parsed.success ||
      !parsed.data.ok ||
      parsed.data.result.op !== 'repo.overview' ||
      parsed.data.operationId !== request.operationId ||
      !matchesForgeOperationResponse(request, parsed.data, metadata, request.repo.host)
    ) {
      failures.push(`${fixture.name}: no valid overview of the requested repository`);
      continue;
    }
    checkOverviewStats(fixture, parsed.data.result.value, failures);
    checkOverviewLists(fixture, parsed.data.result.value, failures);
  }
  return failures;
}

function checkOverviewStats(
  { name, expected }: ForgeOverviewConformanceCase,
  value: RepoOverview,
  failures: string[]
): void {
  for (const [stat, count] of Object.entries(expected.counts)) {
    const observed = value.stats[stat as OverviewStat];
    if (observed?.count !== count)
      failures.push(
        `${name}: ${stat} expected ${String(count)}, received ${String(observed?.count)}`
      );
  }
  for (const stat of expected.absent) {
    if (value.stats[stat] !== undefined)
      failures.push(`${name}: ${stat} is reported but the fixture has no such fact`);
  }
}

function checkOverviewLists(
  { name, expected }: ForgeOverviewConformanceCase,
  value: RepoOverview,
  failures: string[]
): void {
  const numbers = (items: RepoOverview['issues']) => items?.map(item => item.ref.number);
  if (JSON.stringify(numbers(value.pull_requests)) !== JSON.stringify(expected.pullRequests))
    failures.push(`${name}: listed pull requests differ`);
  if (JSON.stringify(numbers(value.issues)) !== JSON.stringify(expected.issues))
    failures.push(`${name}: listed issues differ`);
}

/** The pull request's head as the fixture's repository holds it. */
export interface ForgePrHeadConformanceCase {
  name: string;
  request: Extract<ForgeRequest, { op: 'pr.head' }>;
  expected: { revision: string; ref: string };
}

/**
 * Run an adapter's controlled pull-request fixtures through `pr.head`. The fixture owns
 * which ref its forge keeps at a head; this runner checks the answer names the requested
 * pull request, that commit and that ref.
 */
export async function runForgePrHeadConformance(
  invoke: (request: ForgeRequest) => Promise<ForgeResponse>,
  metadata: PluginMetadata,
  cases: readonly ForgePrHeadConformanceCase[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const fixture of cases) {
    const { request, expected } = fixture;
    const parsed = forgeResponseSchema.safeParse(await invoke(request));
    if (
      !parsed.success ||
      !parsed.data.ok ||
      parsed.data.result.op !== 'pr.head' ||
      parsed.data.operationId !== request.operationId ||
      !matchesForgeOperationResponse(request, parsed.data, metadata, request.ref.repo.host)
    ) {
      failures.push(`${fixture.name}: no valid head of the requested pull request`);
      continue;
    }
    const value = parsed.data.result.value;
    if (value.revision !== expected.revision || value.ref !== expected.ref)
      failures.push(`${fixture.name}: head revision or ref differs`);
  }
  return failures;
}
