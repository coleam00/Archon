import { STORED_LOOP_KIND } from '@archon/paths/stored-loop-kind';
import { authoredNodeWord } from './node-type-name';
import { redactCredentialText } from '@archon/paths/credential-redaction';
import { isRecord } from '@archon/paths/record';
import type { DryRunResult, DryRunSimulation } from './dry-run';
import { firstOperationalFailure } from './dry-run/context';
import type { FixtureDeclaration } from './fixture-runner';
import type { JsonValue } from './output-ref';

/** Compares text the checkout may have converted to CRLF against a fixture's LF expectation. */
const withLfEndings = (text: string): string => text.replaceAll('\r\n', '\n');

export function fixtureOutcomeFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  // A deadline, a probe that cannot start or a missing verdict means the fixture never
  // exercised what it declares, so no expectation, `failed` included, can match it.
  const operational = firstOperationalFailure(result.trace);
  if (operational !== undefined)
    return `operational failure at ${operational.nodeId} cannot satisfy the fixture`;
  if (result.outcome !== declaration.expect) {
    return `expected ${declaration.expect}, dry-run reported ${result.outcome}`;
  }
  if (declaration.expect === 'failed') {
    const failures = result.trace.filter(entry => entry.state === 'failed');
    const declared = declaration['fail-node'];
    const expected = (typeof declared === 'string' ? [declared] : [...(declared ?? [])]).sort();
    const actual = failures.map(f => f.nodeId).sort();
    if (expected.length !== actual.length || expected.some((id, i) => id !== actual[i])) {
      return (
        `expected exactly the failed trace entries [${expected.join(', ')}], got ` +
        (actual.join(', ') || '(none)')
      );
    }
  }
  if (declaration.authored !== undefined && result.completedOutcome !== declaration.authored) {
    return `expected authored outcome ${declaration.authored}, dry-run reported ${result.completedOutcome ?? (result.declaresOutcome ? 'none' : 'undeclared')}`;
  }
  return undefined;
}

/** Every node the fixture declares `reached` completed or was stubbed. */
export function fixtureReachedFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  if (declaration.reached === undefined) return undefined;
  const missingReached = declaration.reached.filter(
    nodeId =>
      !result.trace.some(
        entry =>
          entry.nodeId === nodeId && (entry.state === 'completed' || entry.state === 'stubbed')
      )
  );
  if (missingReached.length > 0) {
    return `required nodes did not complete: ${missingReached.join(', ')}`;
  }
  return undefined;
}

export function fixtureResolvedTextFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  if (declaration['resolved-text-contains'] === undefined) return undefined;
  for (const [nodeId, expectedText] of Object.entries(declaration['resolved-text-contains'])) {
    const traceEntries = result.trace.filter(
      entry =>
        entry.nodeId === nodeId &&
        (entry.state === 'completed' || entry.state === 'stubbed' || entry.state === 'paused')
    );
    const [first] = traceEntries;
    if (first === undefined) {
      return `expected resolved text for node '${nodeId}', but it was not reached`;
    }
    // A `workflow:` step, for one, records no text, whatever its stub returns.
    if (traceEntries.every(entry => entry.resolvedText === undefined)) {
      return `node '${nodeId}' is a '${authoredNodeWord(first.nodeType)}' step with no text to check`;
    }
    // Line endings belong to the checkout, not to the workflow. A command file is read as
    // raw text, so `* text=auto` gives a Windows clone CRLF inside it, while a fixture
    // spells its expectation with `\n` escapes that stay LF everywhere. This declaration is
    // about interpolated content, so it compares on LF alone rather than passing on Linux
    // and failing on Windows for the same workflow. (Workflow YAML is immune: the parser
    // normalizes line breaks in its own scalars.)
    const expected = withLfEndings(expectedText);
    if (
      !traceEntries.some(
        entry =>
          entry.resolvedText !== undefined && withLfEndings(entry.resolvedText).includes(expected)
      )
    ) {
      return `expected node '${nodeId}' resolved text to contain ${JSON.stringify(expectedText)}`;
    }
  }
  return undefined;
}

export function fixtureWaitLabelsFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  if (declaration['wait-labels'] === undefined) return undefined;
  for (const [nodeId, expectedLabels] of Object.entries(declaration['wait-labels'])) {
    const entries = result.trace.filter(
      entry => entry.nodeId === nodeId && entry.attentionAsk !== undefined
    );
    if (entries.length === 0) return `expected labels for wait '${nodeId}', but it was not reached`;
    if (!entries.every(entry => Bun.deepEquals(entry.attentionAsk?.labels ?? {}, expectedLabels))) {
      return `expected wait '${nodeId}' labels to equal ${JSON.stringify(expectedLabels)}`;
    }
  }
  return undefined;
}

/** The session a named resume's first reached turn continues, as the dry-run trace models it. */
export function fixtureSessionContinuesFailure(
  result: DryRunResult,
  declaration: FixtureDeclaration
): string | undefined {
  if (declaration['session-continues'] === undefined) return undefined;
  for (const [nodeId, expected] of Object.entries(declaration['session-continues'])) {
    const entry = result.trace.find(e => e.nodeId === nodeId && e.session !== undefined);
    if (entry?.session === undefined) {
      return `expected node '${nodeId}' to continue a named session, but it was not reached`;
    }
    if (entry.session.continues !== expected) {
      return `expected node '${nodeId}' to continue '${expected}', but it continues '${entry.session.continues}'`;
    }
  }
  return undefined;
}

/**
 * Every value the fixture declares in `outputs`, then in `returns`, is what executed code
 * returned in this walk. In a loop the last recorded round counts.
 */
export function fixtureOutputsFailure(
  simulation: DryRunSimulation,
  declaration: FixtureDeclaration,
  returnsNode: string | undefined,
  credentialValues: readonly string[]
): string | undefined {
  for (const [nodeId, expected] of Object.entries(declaration.outputs ?? {})) {
    const failure = computedValueFailure(simulation, nodeId, expected, credentialValues);
    if (failure !== undefined) return failure;
  }
  if (declaration.returns === undefined) return undefined;
  if (returnsNode === undefined) {
    return "cannot check the workflow's result: the workflow declares no 'returns'";
  }
  const { outcome } = simulation.result;
  if (outcome !== 'completed') {
    return `cannot check the workflow's result: the walk ended ${outcome}, and only a completed run has a result`;
  }
  const failure = computedValueFailure(
    simulation,
    returnsNode,
    declaration.returns,
    credentialValues
  );
  return failure === undefined ? undefined : `the workflow's result: ${failure}`;
}

function computedValueFailure(
  simulation: DryRunSimulation,
  nodeId: string,
  expected: JsonValue,
  credentialValues: readonly string[]
): string | undefined {
  const computed = computedValue(simulation, nodeId);
  if ('refusal' in computed)
    return `cannot check the output of node '${nodeId}': ${computed.refusal}`;
  const difference = firstDifference(expected, computed.value, 'output');
  return difference === undefined
    ? undefined
    : `node '${nodeId}' ${describeDifference(difference, credentialValues)}`;
}

function computedValue(
  { result, computed }: DryRunSimulation,
  nodeId: string
): { value: JsonValue } | { refusal: string } {
  const entry = result.trace.filter(candidate => candidate.nodeId === nodeId).at(-1);
  if (entry === undefined) return { refusal: 'the walk did not reach a node with this id' };
  switch (entry.state) {
    case 'skipped':
      return { refusal: `it was skipped (${entry.reason})` };
    case 'failed':
      return { refusal: 'it failed' };
    case 'paused':
      return { refusal: 'the walk stopped there, waiting' };
    case 'stubbed':
      return {
        refusal:
          "its output is a stub, so checking it proves nothing. Only a 'bash' or 'script' node without a stub, under 'exec-code: true', can be checked",
      };
    case 'completed': {
      const value = computed.get(nodeId);
      if (value !== undefined) return { value };
      return {
        refusal:
          `a '${authoredNodeWord(entry.nodeType)}' node runs no code of its own` +
          (entry.nodeType === STORED_LOOP_KIND ? '. Check the node in its body' : ''),
      };
    }
  }
}

interface ValueDifference {
  readonly place: string;
  readonly expected: JsonValue;
  /** Absent when the output has no such field. */
  readonly actual?: JsonValue;
}

/**
 * The first place where `actual` is not what the fixture expects. A mapping with keys checks
 * only those keys, at any depth; every other value must be equal. An empty mapping names no
 * key to check, so it equals only an empty mapping instead of passing on everything.
 */
function firstDifference(
  expected: JsonValue,
  actual: JsonValue,
  place: string
): ValueDifference | undefined {
  if (isRecord(expected) && isRecord(actual) && Object.keys(expected).length > 0) {
    for (const [key, value] of Object.entries(expected)) {
      const field = `${place}.${key}`;
      if (!Object.hasOwn(actual, key)) return { place: field, expected: value };
      const difference = firstDifference(value, actual[key], field);
      if (difference !== undefined) return difference;
    }
    return undefined;
  }
  const equal =
    typeof expected === 'string' && typeof actual === 'string'
      ? withLfEndings(expected) === withLfEndings(actual)
      : Bun.deepEquals(expected, actual);
  return equal ? undefined : { place, expected, actual };
}

function describeDifference(
  { place, expected, actual }: ValueDifference,
  credentialValues: readonly string[]
): string {
  const mask = (text: string): string => redactCredentialText(text, { values: credentialValues });
  // Texts are masked before they are encoded: a text that is itself JSON would escape a secret
  // twice, a form the mask does not know. The second pass covers keys and numbers.
  const show = (value: JsonValue): string =>
    mask(
      JSON.stringify(value, (_key, part: unknown) => (typeof part === 'string' ? mask(part) : part))
    );
  const wanted = `${mask(place)}: expected ${show(expected)}`;
  if (actual === undefined) return `${wanted}, but the field is missing`;
  const got = show(actual);
  const hidden = got === show(expected) ? ' (they differ in a masked part)' : '';
  return `${wanted}, got ${got}${hidden}`;
}
