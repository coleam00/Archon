import type { IIsolationStore, IsolationEnvironmentRow } from '@archon/isolation';
import type { Codebase, CreateCodebaseInput, UpdateCodebaseInput } from '../schemas/codebase';
import type { User, IdentityPlatform } from '../schemas/user';
import type {
  Conversation,
  ConversationCheckout,
  UpdateConversationInput,
} from '../schemas/conversation';
import type { MessageRow } from '../schemas/message';
import type { IWorkflowEngine } from '@archon/workflows/engine-port';
import type { WorkflowOperations } from '../operations/workflow-operations';
import type { MergedConfig } from '../config/config-types';
import type { WorkflowDeps } from '@archon/workflows/deps';

export interface IWorkflowHostStore {
  codebases: {
    getCodebase(id: string): Promise<Codebase | null>;
    findCodebaseByDefaultCwd(cwd: string): Promise<Codebase | null>;
    findCodebaseByPathPrefix(cwd: string): Promise<Codebase | null>;
    findCodebaseByRepoUrl(url: string): Promise<Codebase | null>;
    /**
     * Every row as stored, for finding a project: an unusable stored path must not fail the
     * scan. Read a row with `getCodebase`, or check it with `assertAbsoluteDefaultCwd`, before
     * using its `default_cwd`.
     */
    listCodebaseClaims(): Promise<readonly Codebase[]>;
    /**
     * `place` puts the project's checkout at its `default_cwd`. It runs at most once, under the
     * registration lock, after the registration is found available and before the row is
     * written; a throw refuses the registration. The store does not undo it when the write then
     * fails: the caller removes the checkout with `removeCheckoutUnlessRegistered`.
     */
    createCodebase(
      data: CreateCodebaseInput,
      options?: { place?: () => Promise<void> }
    ): Promise<Codebase>;
    /**
     * Run `work` under the lock that registrations, renames and checkout placement share, with
     * every row as stored, read once the lock is held. PostgreSQL can run `work` again after a
     * conflict, so it must be safe to repeat. Keep it short, never a clone or a recursive
     * delete: other writers wait for it. It must not call the store, whose lock it holds.
     */
    withRegistrationLock<T>(work: (registered: readonly Codebase[]) => Promise<T>): Promise<T>;
    updateCodebase(target: Pick<Codebase, 'id' | 'name'>, data: UpdateCodebaseInput): Promise<void>;
    getCodebaseCommands(id: string): Promise<Codebase['commands']>;
    updateCodebaseCommands(id: string, commands: Codebase['commands']): Promise<void>;
  };
  users: {
    getUserById(id: string): Promise<User | null>;
    /** The user a platform identity maps to, or null; never writes. */
    findUserByPlatformIdentity(platform: IdentityPlatform, id: string): Promise<User | null>;
    findOrCreateUserByPlatformIdentity(
      platform: IdentityPlatform,
      id: string,
      displayName?: string
    ): Promise<User | null>;
  };
  conversations: {
    getConversationById(id: string): Promise<Conversation | null>;
    updateConversation(id: string, updates: UpdateConversationInput): Promise<void>;
    /** Bind a checkout only while the conversation is on `project`; false when it is not. */
    bindConversationCheckout(
      id: string,
      project: string,
      checkout: ConversationCheckout
    ): Promise<boolean>;
  };
  messages: {
    addMessage(
      conversationId: string,
      role: MessageRow['role'],
      content: string,
      metadata?: Record<string, unknown>,
      userId?: string
    ): Promise<MessageRow>;
  };
  isolation: IIsolationStore & {
    listByCodebase(codebaseId: string): Promise<readonly IsolationEnvironmentRow[]>;
    /** The active environment on `branch` in the codebase, whichever workflow type created it. */
    findActiveByBranchName(
      codebaseId: string,
      branch: string
    ): Promise<IsolationEnvironmentRow | null>;
    findLatestByCodebaseAndWorkingPath(
      codebaseId: string,
      workingPath: string,
      createdBefore: Date
    ): Promise<IsolationEnvironmentRow | null>;
  };
}

/**
 * The host records as a reader holds them: per namespace, the methods that only read, so a
 * holder (the server's routes and its Web hosting, and CLI commands) cannot call a write. Each
 * method is here because its implementation writes nothing, not because of its name
 * (`findOrCreateUserByPlatformIdentity` writes). The store's half is `WorkflowStoreReader`.
 */
export interface WorkflowHostRecordsReader {
  codebases: Pick<
    IWorkflowHostStore['codebases'],
    | 'getCodebase'
    | 'findCodebaseByDefaultCwd'
    | 'findCodebaseByPathPrefix'
    | 'findCodebaseByRepoUrl'
    | 'listCodebaseClaims'
    | 'getCodebaseCommands'
  >;
  users: Pick<IWorkflowHostStore['users'], 'getUserById' | 'findUserByPlatformIdentity'>;
  conversations: Pick<IWorkflowHostStore['conversations'], 'getConversationById'>;
  isolation: Pick<
    IWorkflowHostStore['isolation'],
    | 'getById'
    | 'listActive'
    | 'listByCodebase'
    | 'findLatestByCodebaseAndWorkingPath'
    | 'findActiveByWorkflow'
    | 'findActiveByBranchName'
    | 'readCheckoutHolder'
  >;
}

/** One workflow host: the engine, operations, queries and termination share `deps.store`. */
export interface WorkflowHost {
  deps: Omit<WorkflowDeps, 'loadConfig'> & { loadConfig: (cwd: string) => Promise<MergedConfig> };
  records: IWorkflowHostStore;
  engine: IWorkflowEngine;
  operations: WorkflowOperations;
}
