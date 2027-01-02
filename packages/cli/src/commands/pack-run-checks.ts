/**
 * The checks `archon pack bindings` runs on the run-ended and asks-settled files it writes,
 * as `archon trigger check` checks them. The store check reads only config.yaml, so a dry
 * run runs it; the others read the install database, which a dry run does not open.
 */
import { loadConfig } from '@archon/core/config/config-loader';
import { loadStoreSelection } from '@archon/core/config/store-selection';
import * as codebaseDb from '@archon/core/db/codebases';
import { getUserById } from '@archon/core/db/users';
import { knownUserIn } from '@archon/core/workflows/binding-acceptance';
import { registeredProjectForPath } from '@archon/core/services/codebase-checkout-resolver';
import { withOneDefinitionsRead } from '@archon/core/workflows/definition-source';
import { triggerChecks } from '@archon/core/workflows/on-binding-checks';
import type { OnBinding } from '@archon/core/workflows/trigger-files';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { runEndedBindingProblem } from '@archon/workflows/pack-binding-rule';
import { createCliGithubDeps } from '../utils/command-host';

/**
 * Refuses run-ended and asks-settled files on a file-store install, which has no items or
 * asks for them to start from. It reads only config.yaml and opens no database, so a dry
 * run runs it as the apply does.
 */
export async function assertRunChecksSupported(
  checks: readonly { id: string; check: OnBinding }[]
): Promise<void> {
  if (checks.length === 0 || (await loadStoreSelection()) !== 'files') return;
  const ids = [...new Set(checks.map(({ id }) => id))];
  throw new FileStoreUnsupportedError(`Run-ended and asks-settled bindings (${ids.join(', ')})`);
}

/**
 * Check every run-ended and asks-settled file as `archon trigger check` checks it before any
 * is written: a file with a problem would refuse every start it makes once the operator copies
 * it into the triggers directory, and one that never starts or loops is refused with it. This
 * reads the install database, so `assertRunChecksSupported` runs first and refuses a file store.
 */
export async function assertRunChecks(
  checks: readonly { id: string; check: OnBinding }[]
): Promise<void> {
  // One read of each base for all of them.
  const deps = withOneDefinitionsRead({
    loadConfig,
    // Without the install's codebase records each checkout is its own project: a duplicate
    // of an installed file, or one in another checkout, is left to `archon trigger check`.
    projectKeyOf: async () => null,
    // The base is the one a start reads: the binding's, else the registered default.
    projectOf: (cwd: string) => registeredProjectForPath(cwd, codebaseDb),
    isKnownUser: knownUserIn({ getUserById }),
    githubDeps: createCliGithubDeps,
  });
  const found = await triggerChecks(
    checks.map(({ check }) => check),
    deps
  );
  // Without the fix: for a pack's file it is the apply that this refuses.
  const problems = checks.flatMap(({ id, check }, index) =>
    found[index].map(({ problem }) => `  ${bindingProblem(id, check, problem)}`)
  );
  if (problems.length > 0)
    throw new Error(['Bindings have problems:', ...problems, 'Nothing was written.'].join('\n'));
}

/** A problem of one file of the binding `id`, naming which of its files it is. */
function bindingProblem(id: string, file: OnBinding, problem: string): string {
  switch (file.kind) {
    case 'runEnded':
      return runEndedBindingProblem(id, file.trigger.outcome, problem);
    case 'asksSettled': {
      const { option } = file.trigger;
      return `Binding '${id}'${option === undefined ? '' : ` (option '${option}')`}: ${problem}`;
    }
    case 'runFailed':
    case 'limitUsedUp':
      return `Binding '${id}': ${problem}`;
  }
}
