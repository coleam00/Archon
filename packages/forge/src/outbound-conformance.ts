import { matchesCommitChecks, matchesForgeOperationResponse } from './response-match';
import type { DispatchHosts } from './discovery';
import type { SettledChecksResult } from './events';
import {
  forgeResponseSchema,
  mutationTarget,
  type ChecksState,
  type CheckObservation,
  type ChecksObservation,
  type ForgeError,
  settledChecks,
  type ForgeMutationFailure,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
  type RepoOverview,
  type ForgePrRecord,
} from './operations';

/** A repository-addressed fixture names its own host as both the identity and the claim. */
function repositoryHosts(host: string): DispatchHosts {
  return { repository: host, selected: host, aliased: false };
}

type ChecksReadRequest = Extract<ForgeRequest, { op: 'checks.state' | 'checks.commit' }>;
type ChecksReadResult = Extract<ForgeResponse, { ok: true }>['result'];

/**
 * A controlled repository and what a checks read of it must answer: the checks at a pull
 * request (`checks.state`), or at a commit or branch head (`checks.commit`). `settled`, when
 * given, is what `settledChecks` must make of the answer, so a case proves the verdict a
 * wait will reach, not only the facts.
 */
export interface ForgeReadConformanceCase {
  name: string;
  request: ChecksReadRequest;
  expected: {
    revision: string;
    state: ChecksState;
    units: readonly (Pick<CheckObservation['unit'], 'kind' | 'id'> &
      Pick<CheckObservation, 'rerun'>)[];
    approvalPending?: ChecksObservation['approvalPending'];
    settled?: SettledChecksResult | null;
  };
}

/** Run an adapter's controlled repository fixtures through its real operation boundary. */
export async function runForgeReadConformance(
  invoke: (request: ForgeRequest) => Promise<ForgeResponse>,
  cases: readonly ForgeReadConformanceCase[]
): Promise<string[]> {
  const failures: string[] = [];
  for (const fixture of cases) {
    const answer = checksAnswer(fixture.request, await invoke(fixture.request));
    if (answer) checkReadAnswer(fixture, answer, failures);
    else failures.push(`${fixture.name}: no valid check observation`);
  }
  return failures;
}

type ChecksAnswer = {
  operationId: string;
  result: Extract<ChecksReadResult, { op: ChecksReadRequest['op'] }>;
};

/** The checks observation a response carries for the operation `request` asked, if any. */
function checksAnswer(request: ChecksReadRequest, raw: ForgeResponse): ChecksAnswer | undefined {
  const parsed = forgeResponseSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.ok) return undefined;
  const { operationId, result } = parsed.data;
  if (result.op !== request.op || (result.op !== 'checks.state' && result.op !== 'checks.commit'))
    return undefined;
  return { operationId, result };
}

function checkReadAnswer(
  fixture: ForgeReadConformanceCase,
  { operationId, result }: ChecksAnswer,
  failures: string[]
): void {
  const { request, expected } = fixture;
  const value = result.value;
  if (
    operationId !== request.operationId ||
    !answersTarget(request, result) ||
    value.revision !== expected.revision ||
    value.summary.state !== expected.state
  )
    failures.push(`${fixture.name}: correlation, target, revision or state differs`);
  if (expected.approvalPending !== undefined && value.approvalPending !== expected.approvalPending)
    failures.push(`${fixture.name}: approval evidence differs`);
  if (expected.settled !== undefined && settledChecks(value) !== expected.settled)
    failures.push(`${fixture.name}: settled verdict differs`);
  checkExpectedUnits(fixture, value, failures);
}

/**
 * Whether a checks answer is about what the request names. A commit read is held to the
 * host's own rule, so a plugin that ignores a named branch, or answers it without the set
 * that branch requires, fails here as it would at the host.
 */
function answersTarget(request: ChecksReadRequest, result: ChecksReadResult): boolean {
  if (request.op === 'checks.commit')
    return result.op === 'checks.commit' && matchesCommitChecks(request, result.value);
  return (
    result.op === 'checks.state' &&
    result.value.ref.number === request.ref.number &&
    result.value.ref.repo.host === request.ref.repo.host &&
    result.value.ref.repo.path === request.ref.repo.path
  );
}

function checkExpectedUnits(
  fixture: ForgeReadConformanceCase,
  value: { units: readonly CheckObservation[] },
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
      !matchesForgeOperationResponse(fixture.request, parsed.data, metadata, repositoryHosts(host))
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
      !matchesForgeOperationResponse(
        request,
        parsed.data,
        metadata,
        repositoryHosts(request.repo.host)
      )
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
      !matchesForgeOperationResponse(
        request,
        parsed.data,
        metadata,
        repositoryHosts(request.ref.repo.host)
      )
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

type CommitPullRequest = Pick<ForgePrRecord, 'repo' | 'number' | 'state' | 'head_revision'>;

/** A commit of the fixture's repository, and the pull requests its forge has for it. */
export interface ForgePrOfCommitConformanceCase {
  name: string;
  request: Extract<ForgeRequest, { op: 'pr.of-commit' }>;
  /** Every pull request that contains the commit, in any order. */
  expected: 'unknown_commit' | readonly CommitPullRequest[];
}

/**
 * Run an adapter's controlled commits through `pr.of-commit`. Give it a commit with no pull
 * request, one with several, one with more than a page of them and one the forge does not
 * have: a list cut short, or an unknown commit answered as one without a pull request, fails.
 */
export async function runForgePrOfCommitConformance(
  invoke: (request: ForgeRequest) => Promise<ForgeResponse>,
  metadata: PluginMetadata,
  cases: readonly ForgePrOfCommitConformanceCase[]
): Promise<string[]> {
  const listed = (prs: readonly CommitPullRequest[]): string =>
    JSON.stringify(
      prs
        .map(({ repo, number, state, head_revision }) =>
          [repo.host, repo.path, String(number), state, head_revision ?? ''].join(' ').toLowerCase()
        )
        .sort()
    );
  const failures: string[] = [];
  for (const { name, request, expected } of cases) {
    const parsed = forgeResponseSchema.safeParse(await invoke(request));
    if (
      !parsed.success ||
      !parsed.data.ok ||
      parsed.data.result.op !== 'pr.of-commit' ||
      parsed.data.operationId !== request.operationId ||
      !matchesForgeOperationResponse(
        request,
        parsed.data,
        metadata,
        repositoryHosts(request.repo.host)
      )
    ) {
      failures.push(`${name}: no valid answer for the requested commit`);
      continue;
    }
    const value = parsed.data.result.value;
    if (value.kind === 'unknown_commit' || expected === 'unknown_commit') {
      if (value.kind !== expected) failures.push(`${name}: whether the commit is known differs`);
    } else if (listed(value.pull_requests) !== listed(expected))
      failures.push(`${name}: listed pull requests differ`);
  }
  return failures;
}
