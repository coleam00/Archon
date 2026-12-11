// @archon-test-isolated
import {
  callAttentionOperation,
  runAttentionConformance,
} from './attention-operations.conformance';

runAttentionConformance('core', ({ deps }) => ({
  call: (op, input) => callAttentionOperation(deps, op, input),
}));
