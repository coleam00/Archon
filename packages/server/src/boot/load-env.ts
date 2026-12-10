import { resolve } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import { loadArchonEnv, loadSourceCheckoutEnv } from '@archon/paths/env-loader';

// import.meta.dir is frozen at build time; compiled binaries use Archon env files.
if (!BUNDLED_IS_BINARY) {
  loadSourceCheckoutEnv(resolve(import.meta.dir, '..', '..', '..', '..', '.env'));
}

loadArchonEnv(process.cwd());
