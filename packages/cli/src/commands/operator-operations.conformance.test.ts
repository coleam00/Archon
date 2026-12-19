// @archon-test-isolated
/** The operator operations through the CLI's dispatch, typed as a person or script types them. */
import { trackTempRoots } from '@archon/paths/test-utils';
import { runOperatorConformance } from '@archon/core/operations/operation.conformance';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { cliSurface } from '../test-support/operation-surface';
import { OPERATOR_TEXT } from './operator-operations';

const track = trackTempRoots();

runOperatorConformance(
  'the CLI',
  ({ home, deps, store }) =>
    cliSurface(operatorOperations, { ...deps, store }, home, track, OPERATOR_TEXT),
  [],
  { namesOperator: true }
);
