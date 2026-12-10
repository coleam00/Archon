import { resolve } from 'node:path';
import { BUNDLED_IS_BINARY } from '@archon/paths/bundled-build';
import { loadServerEnv } from './server-env';

// import.meta.dir is frozen at build time; compiled binaries use Archon env files only.
loadServerEnv(BUNDLED_IS_BINARY ? undefined : resolve(import.meta.dir, '..', '..', '..', '..'));
