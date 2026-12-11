// @archon-test-isolated
/** The operator operations through the CLI, read back as a script would read them. */
import { trackTempRoots } from '@archon/paths/test-utils';
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { operatorCliOperations } from '../routes/operator-operations';
import { cliSurface } from '../test-support/operation-surface';

const track = trackTempRoots();

runOperatorConformance('the CLI', ({ deps, store }) =>
  cliSurface(operatorOperations, operatorCliOperations.declarations, { ...deps, store }, track)
);
