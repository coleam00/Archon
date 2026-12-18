/**
 * Side-effect entry point, run as the FIRST import of every entry point so it runs before
 * any module reads process.env at initialization time.
 *
 * 1. A source run (not a compiled binary, which has no checkout) refuses to start when an
 *    env file at the root of the Archon checkout it runs from names an install-only key
 *    (see `refuseCheckoutInstallKeys`). This comes first: once it passes, no checkout file
 *    names an install key, so Bun's autoload cannot have set one and the strip below cannot
 *    delete an exported one.
 * 2. Strips every key named in CWD .env files, regardless of source. Detached children then
 *    get Archon's install-context keys back (see stripCwdEnv).
 *
 * Imports no logger, directly or indirectly: the logger reads LOG_LEVEL when it loads.
 *
 * @example
 * // packages/cli/src/cli.ts — must be the very first import
 * import '@archon/paths/strip-cwd-env-boot';
 */
import { BUNDLED_IS_BINARY } from './bundled-build';
import { refuseCheckoutInstallKeys } from './install-only-keys';
import { getSourceRepoRoot } from './source-root';
import { type CwdEnvStrip, stripCwdEnv } from './strip-cwd-env';

if (!BUNDLED_IS_BINARY) refuseCheckoutInstallKeys(getSourceRepoRoot());

/** What the boot strip removed in this process; `archon doctor` shows it. */
export const cwdEnvStrip: CwdEnvStrip = stripCwdEnv();
