/**
 * Core Zod schemas and derived types.
 *
 * All data-shape types are derived from schemas via `z.infer<typeof schema>`.
 * Schemas may import plain `zod`; OpenAPI annotations use `@hono/zod-openapi`.
 */

// Conversation
export { conversationRowSchema, identityPlatformSchema } from './conversation';
export type { Conversation, IdentityPlatform } from './conversation';

// Message
export { messageRowSchema } from './message';

// User
export { userRowSchema } from './user';
export type { User, UserIdentity, UserRole } from './user';

// Codebase
export { codebaseRowSchema } from './codebase';
export type { Codebase } from './codebase';

// Session
export { sessionRowSchema, sessionMetadataSchema, SESSION_TRANSITION_REASONS } from './session';
export type { Session } from './session';

// WorkflowEvent
export { workflowEventRowSchema } from './workflow-event';

// WorkflowRun requests and dashboard types
export {
  dashboardWorkflowRunSchema,
  listDashboardRunsOptionsSchema,
  dashboardRunsResultSchema,
} from './workflow-run';
export type { DashboardWorkflowRun, ListedWorkflowRun } from './workflow-run';
