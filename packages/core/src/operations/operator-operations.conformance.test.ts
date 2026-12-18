// @archon-test-isolated
import { attentionClaimLeaseConformance } from './attention-claim-operations.conformance';
import { coreSurface, runOperatorConformance } from './operation.conformance';
import { operatorOperations } from './operator-operations';

runOperatorConformance(
  'core',
  ({ deps, users }) => coreSurface(operatorOperations, deps, users),
  // The lease's default and cap come from one input schema, so one surface proves them.
  [attentionClaimLeaseConformance],
  { signsIn: true, namesOperator: true }
);
