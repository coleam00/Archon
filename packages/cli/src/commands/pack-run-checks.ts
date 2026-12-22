/**
 * The checks `archon pack bindings` runs on the run-ended and asks-settled files it writes,
 * as `archon trigger check` checks them, and the config every read of the command uses. The
 * store check reads only config.yaml, so a dry run runs it; the others read the install
 * database, which a dry run does not open.
 */
import { loadConfig } from '@archon/core/config/config-loader';
import { loadStoreSelection } from '@archon/core/config/store-selection';
import * as codebaseDb from '@archon/core/db/codebases';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { asksSettledTriggerCheck } from '@archon/core/workflows/asks-settled';
import { withOneDefinitionsRead } from '@archon/core/workflows/definition-source';
import type {
  AsksSettledBinding,
  OnBinding,
  RunEndedBinding,
} from '@archon/core/workflows/run-ended';
import { runEndedTriggerCheck } from '@archon/core/workflows/run-ended-checks';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { runEndedBindingProblem } from '@archon/workflows/pack-binding-rule';

/**
 * The config every read of `pack bindings` uses. It writes files only where it is told to,
 * so a missing ~/.archon/config.yaml stays missing, also under `--dry-run`.
 */
export function readConfig(cwd?: string) {
  return loadConfig(cwd, { readOnly: true });
}

/**
 * Check every run-ended file as `archon trigger check` checks it before any is written: a
 * file with a problem would refuse every start it makes once the operator copies it into the
 * triggers directory, and one that never starts or loops is refused with it.
 */
async function assertRunEndedChecks(
  ended: readonly { id: string; check: RunEndedBinding }[]
): Promise<void> {
  if (ended.length === 0) return;
  const found = await runEndedTriggerCheck(
    ended.map(item => item.check),
    // Without the install's codebase records each checkout is its own project: a duplicate
    // of an installed file, or one in another checkout, is left to `archon trigger check`.
    withOneDefinitionsRead({
      loadConfig: readConfig,
      projectKeyOf: async () => null,
      // The base is the one a start reads: the binding's, else the registered default.
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    })
  );
  const problems = ended.flatMap(({ id, check }, index) =>
    found[index].map(problem => `  ${runEndedBindingProblem(id, check.runEnded.outcome, problem)}`)
  );
  if (problems.length > 0)
    throw new Error(
      ['Run-ended bindings have problems:', ...problems, 'Nothing was written.'].join('\n')
    );
}

/** The same check for every asks-settled file, as `archon trigger check` checks it. */
async function assertAsksSettledChecks(
  asks: readonly { id: string; check: AsksSettledBinding }[]
): Promise<void> {
  if (asks.length === 0) return;
  const found = await asksSettledTriggerCheck(
    asks.map(item => item.check),
    // As for run-ended bindings, a duplicate among installed files is left to `trigger check`.
    withOneDefinitionsRead({
      loadConfig: readConfig,
      projectKeyOf: async () => null,
      // The base is the one a start reads: the binding's, else the registered default.
      projectOf: cwd => registeredProjectForPath(cwd, codebaseDb),
    })
  );
  const problems = asks.flatMap(({ id, check }, index) =>
    found[index].map(
      problem =>
        `  Binding '${id}'${check.asksSettled.option === undefined ? '' : ` (option '${check.asksSettled.option}')`}: ${problem}`
    )
  );
  if (problems.length > 0)
    throw new Error(
      ['Asks-settled bindings have problems:', ...problems, 'Nothing was written.'].join('\n')
    );
}

/**
 * Refuses run-ended and asks-settled files on a file-store install, which has no items or
 * asks for them to start from. It reads only config.yaml and opens no database, so a dry
 * run runs it as the apply does.
 */
export async function assertRunChecksSupported(
  checks: readonly { id: string; check: OnBinding }[]
): Promise<void> {
  if (checks.length === 0 || (await loadStoreSelection()) !== 'files') return;
  const ids = (kind: 'runEnded' | 'asksSettled') => [
    ...new Set(checks.filter(({ check }) => kind in check).map(item => item.id)),
  ];
  const ended = ids('runEnded');
  throw new FileStoreUnsupportedError(
    ended.length > 0
      ? `Run-ended bindings (${ended.join(', ')})`
      : `Asks-settled bindings (${ids('asksSettled').join(', ')})`
  );
}

/**
 * Every run-ended and asks-settled file's check, each kind by its own. They read the install
 * database, so `assertRunChecksSupported` runs first and refuses a file store.
 */
export async function assertRunChecks(
  checks: readonly { id: string; check: OnBinding }[]
): Promise<void> {
  await assertRunEndedChecks(
    checks.flatMap(({ id, check }) => ('runEnded' in check ? [{ id, check }] : []))
  );
  await assertAsksSettledChecks(
    checks.flatMap(({ id, check }) => ('asksSettled' in check ? [{ id, check }] : []))
  );
}
