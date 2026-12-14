// Loaded by every Bun child of a test run through `BUN_OPTIONS` (see network-guard.ts).
// It imports nothing from `bun:test`: a child is not a test runner.
import { installNetworkGuard } from './network-guard';

installNetworkGuard();
