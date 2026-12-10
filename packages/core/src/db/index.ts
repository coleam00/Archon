/**
 * Database module exports
 *
 * Both namespace and direct imports are available:
 *   import { conversationDb, codebaseDb } from '@archon/core/db';  // Namespaced
 *   import { getOrCreateConversation } from '@archon/core/db';     // Direct
 *
 * Namespace imports provide clearer origin when using multiple modules
 * in the same file.
 */

// Connection management
export { getDatabase, closeDatabase } from './connection';
export type { IDatabase } from './adapters/types';

// Re-export namespaced for convenience
export * as conversationDb from './conversations';
export * as codebaseDb from './codebases';
export * as sessionDb from './sessions';
export * as isolationEnvDb from './isolation-environments';
export * as workflowDb from './workflows';
export * as workflowNodeSessionDb from './workflow-node-sessions';
export * as workflowRunNodeSessionDb from './workflow-run-node-sessions';
export * as userDb from './users';

// Also export individual functions for direct imports
export * from './conversations';
export * from './codebases';
export * from './sessions';
export * from './isolation-environments';
export * from './workflows';
export * from './resource-starts';
export * from './workflow-node-sessions';
export * from './workflow-run-node-sessions';
export * from './users';
