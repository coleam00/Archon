/**
 * The checks `archon pack bindings` runs on the run-ended and asks-settled files it writes,
 * as `archon trigger check` checks them, and the config every read of the command uses.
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
import { providerRegistry } from '@archon/providers';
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
 * file that fails a run's preflight would fail every item run of its ended workflow once the
 * operator copies it into the triggers directory, and one that never starts or loops is
 * refused with it.
 */
async function assertRunEndedChecks(
  ended: readonly { id: string; check: RunEndedBinding }[]
): Promise<void> {
  if (ended.length === 0) return;
  // The file store has no items, so a run-ended binding can never start anything there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Run-ended bindings (${[...new Set(ended.map(item => item.id))].join(', ')})`
    );
  const found = await runEndedTriggerCheck(
    ended.map(item => item.check),
    // Without the install's codebase records each checkout is its own project: a duplicate
    // of an installed file, or one in another checkout, is left to `archon trigger check`.
    withOneDefinitionsRead({
      loadConfig: readConfig,
      providers: providerRegistry,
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
  // The file store has no items or asks, so an asks-settled binding never starts there.
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError(
      `Asks-settled bindings (${asks.map(item => item.id).join(', ')})`
    );
  const found = await asksSettledTriggerCheck(
    asks.map(item => item.check),
    // As for run-ended bindings, a duplicate among installed files is left to `trigger check`.
    withOneDefinitionsRead({
      loadConfig: readConfig,
      providers: providerRegistry,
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

/** Every run-ended and asks-settled file's check, each kind by its own. */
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
