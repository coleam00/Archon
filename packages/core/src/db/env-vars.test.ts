// @archon-test-isolated
import { projectEnvVarContract } from '../test/project-store-contract';
import { useScratchHomeDatabase } from '../test/scratch-home-database';

useScratchHomeDatabase();
projectEnvVarContract();
