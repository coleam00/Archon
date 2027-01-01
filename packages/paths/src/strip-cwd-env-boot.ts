/**
 * Side-effect entry point, run as the FIRST import of every entry point so it runs before
 * any module reads process.env at initialization time.
 *
 * 1. A source run (not a compiled binary, which has no checkout) refuses to start when an
 *    env file at the root of the Archon checkout it runs from names an install-only key
 *    (see `refuseCheckoutInstallKeys`). This comes first: once it passes, no checkout file
 *    names an install key, so Bun's autoload cannot have set one and the strip below cannot
 *    delete an exported one.
 * 2. Strips every key named in CWD .env files, regardless of source, except the install-only
 *    keys, which it leaves to the install env, and the telemetry keys, which it
 *    removes only when the value may come from those files or the same files in a directory
 *    above (see stripCwdEnv).
 * 3. Refuses to start when Bun may have autoloaded those CWD files and they name an
 *    install-only key (see `refuseAutoloadedInstallKeys`): the value in the process may then
 *    be the target repo's rather than the operator's export.
 * 4. Sets git's automatic maintenance to run in the foreground, for this process's git and
 *    every git a run starts (see `holdGitMaintenanceLock`).
 *
 * Imports no logger, directly or indirectly: the logger reads LOG_LEVEL when it loads.
 *
 * @example
 * // packages/cli/src/cli.ts — must be the very first import
 * import '@archon/paths/strip-cwd-env-boot';
 */
import { BUNDLED_IS_BINARY } from './bundled-build';
import { holdGitMaintenanceLock } from './git-config-env';
import { refuseAutoloadedInstallKeys, refuseCheckoutInstallKeys } from './install-only-keys';
import { getSourceRepoRoot } from './source-root';
import { type CwdEnvStrip, stripCwdEnv } from './strip-cwd-env';

if (!BUNDLED_IS_BINARY) refuseCheckoutInstallKeys(getSourceRepoRoot());

/** What the boot strip removed in this process; `archon doctor` shows it. */
export const cwdEnvStrip: CwdEnvStrip = stripCwdEnv();

refuseAutoloadedInstallKeys(cwdEnvStrip);

holdGitMaintenanceLock();
