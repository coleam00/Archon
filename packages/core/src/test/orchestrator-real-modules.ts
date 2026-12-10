/**
 * Real modules the orchestrator-agent harness keeps under its mocks. The harness imports
 * this before it mocks '@archon/providers' and 'fs', so these stay the real ones.
 */
import { descriptor } from '../../../providers/src/community/pi/descriptor';
import { descriptorRegistration } from '../../../providers/src/descriptor-registration';

export { CODEX_CREDENTIAL_ENV } from '../../../providers/src/codex/credential-env';
export { processScopedProviderSettings } from '../../../providers/src/maintained-descriptors';
/** Real, so a test that checks what a turn persists sees a synchronous write too. */
export { writeFileSync } from 'node:fs';

/**
 * The real Pi registration, so a `pi` turn resolves its vendor from the model and checks
 * the stored kind against Pi's own credential spec. It never builds a provider.
 */
export const piRegistration = descriptorRegistration(descriptor, () => {
  throw new Error('the harness never instantiates Pi');
});
