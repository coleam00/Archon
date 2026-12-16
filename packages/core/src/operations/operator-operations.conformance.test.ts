// @archon-test-isolated
import { coreSurface, runOperatorConformance } from './operation.conformance';
import { operatorOperations } from './operator-operations';

runOperatorConformance(
  'core',
  ({ deps, users }) => coreSurface(operatorOperations, deps, users),
  [],
  { signsIn: true, namesOperator: true }
);
