// @archon-test-isolated
import { attentionClaimLeaseConformance } from './attention-claim-operations.conformance';
import { itemOrderRaceConformance } from './item-order.conformance';
import { coreSurface, runOperatorConformance } from './operation.conformance';
import { operatorOperations } from './operator-operations';

runOperatorConformance(
  'core',
  ({ deps, users }) => coreSurface(operatorOperations, deps, users),
  // What one schema or the store decides, whichever surface calls, is proved once.
  [attentionClaimLeaseConformance, itemOrderRaceConformance],
  { signsIn: true, namesOperator: true }
);
