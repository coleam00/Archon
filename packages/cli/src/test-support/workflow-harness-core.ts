/** Fakes for `@archon/core`'s config, registration and provider seams. */
import { mock } from 'bun:test';
import type { ComposedDefinitions } from '@archon/core/workflows/definition-source';

mock.module('@archon/core/services/provider-admission', () => ({
  getAgentProvider: () => ({
    checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
  }),
}));

const realRunConfig = await import('@archon/core/config/run-config');
const realSealRunConfig = realRunConfig.sealWorkflowRunConfig;
// Only sealing changes: it needs an encryption key the harness does not set.
mock.module('@archon/core/config/run-config', () => ({
  ...realRunConfig,
  sealWorkflowRunConfig: (...args: Parameters<typeof realSealRunConfig>) => {
    const previous = process.env.TOKEN_ENCRYPTION_KEY;
    try {
      process.env.TOKEN_ENCRYPTION_KEY ??= 'ab'.repeat(32);
      return realSealRunConfig(...args);
    } finally {
      if (previous === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = previous;
    }
  },
}));
mock.module('@archon/core/db/env-vars', () => ({ getCodebaseEnvVars: async () => ({}) }));
mock.module('@archon/core/workflows/branch-launch-source', () => ({
  withBranchLaunchSource: async (
    _repo: string,
    _branch: string,
    prepare: (path: string) => Promise<unknown>
  ) => prepare('/adopted/snapshot'),
}));

/**
 * The base-branch composition, faked: the checkout is passed through as the composed root.
 * Unset definitions keep a harness run on the checkout; a test that sets them gets a run
 * whose definitions came from the base branch.
 */
export const mockLayeredDefinitions: { definitions: unknown } = { definitions: undefined };
mock.module('@archon/core/workflows/definition-source', () => ({
  DefinitionSourceError: class DefinitionSourceError extends Error {},
  withLayeredDefinitions: async (
    input: { checkout: string },
    use: (composed: ComposedDefinitions) => Promise<unknown>
  ) =>
    use({
      root: input.checkout,
      definitions: mockLayeredDefinitions.definitions as ComposedDefinitions['definitions'],
      packSettings: {
        root: input.checkout,
        record: { branch: 'main', commit: 'c0', checkout: input.checkout, local_files: [] },
      },
    }),
  withBasePackSettings: async () => {
    throw new Error('withBasePackSettings is not mocked here');
  },
  withRunPackSettings: async () => {
    throw new Error('withRunPackSettings is not mocked here');
  },
  committedFile: () => async () => false,
  discoverBindingWorkflows: async () => {
    throw new Error('discoverBindingWorkflows is not mocked here');
  },
  bindingDefinitionsPlan: () => {
    throw new Error('bindingDefinitionsPlan is not mocked here');
  },
  startsPinnedInPlace: () => {
    throw new Error('startsPinnedInPlace is not mocked here');
  },
  readBindingDefinitions: () => {
    throw new Error('readBindingDefinitions is not mocked here');
  },
  withOneDefinitionsRead: <T>(deps: T): T => deps,
  resolveDefinitionsBase: async () => {
    throw new Error('resolveDefinitionsBase is not mocked here');
  },
}));

export const mockCreateWorkflowEvent = mock(() => Promise.resolve());
export const mockPersistWorkflowEvent = mock(() => Promise.resolve());

// Mock the @archon/core modules
mock.module('@archon/core', () => ({
  registerRepository: mock(() =>
    Promise.resolve({
      codebaseId: 'cb-auto',
      name: 'test/repo',
      repositoryUrl: null,
      defaultCwd: '/test/path',
      alreadyExisted: false,
    })
  ),
  registerFolder: mock(() =>
    Promise.resolve({
      codebaseId: 'cb-folder',
      name: 'platform',
      repositoryUrl: null,
      defaultCwd: '/test/path',
      defaultBranch: null,
      alreadyExisted: false,
    })
  ),
  loadConfig: mock(() =>
    Promise.resolve({ defaults: {}, assistant: 'claude', assistants: { claude: {} }, commands: {} })
  ),
  resolveTitleRequest: mock((provider: string) => Promise.resolve({ provider, options: {} })),
  loadRepoConfig: mock(() => Promise.resolve({})),
  getUserAiPrefs: mock(() => Promise.resolve({})),
  createWorkflowStore: mock(() => ({
    getCodebaseEnvVars: async () => ({}),
    createWorkflowEvent: mockCreateWorkflowEvent,
    persistWorkflowEvent: mockPersistWorkflowEvent,
  })),
  // requires: [github] gate. Default to a solo-install posture (disabled) so the
  // gate is a no-op for every existing test; the gate-specific tests flip
  // isPerUserGitHubEnabled on per-invocation.
  isPerUserGitHubEnabled: mock(() => false),
  getDecryptedAccessToken: mock(() => Promise.resolve(null)),
}));

class MockProjectRegistrationError extends Error {}
const mockedCore = await import('@archon/core');
mock.module('@archon/core/config/config-loader', () => ({
  loadConfig: (...args: Parameters<typeof mockedCore.loadConfig>) => mockedCore.loadConfig(...args),
  loadRepoConfig: (...args: Parameters<typeof mockedCore.loadRepoConfig>) =>
    mockedCore.loadRepoConfig(...args),
}));
// The registration operation answers a row that already holds the path with these.
const {
  registrationResult,
  existingRepository,
  registeredAfterFailure,
  rejectExistingChoice,
  validateBaseBranch,
} = await import('@archon/core/handlers/clone');
mock.module('@archon/core/handlers/clone', () => ({
  registrationResult,
  existingRepository,
  registeredAfterFailure,
  rejectExistingChoice,
  validateBaseBranch,
  registerRepository: (
    _records: unknown,
    ...args: Parameters<typeof mockedCore.registerRepository>
  ) => mockedCore.registerRepository(...args),
  registerFolder: (_records: unknown, ...args: Parameters<typeof mockedCore.registerFolder>) =>
    mockedCore.registerFolder(...args),
  ProjectRegistrationError: MockProjectRegistrationError,
}));

const realWorkflowAdoption = await import('@archon/core/operations/workflow-adoption');
mock.module('@archon/core/operations/workflow-adoption', () => ({
  // No test adopts unless it opts in; a loud default keeps an unexpected lane from
  // silently falling through to a fresh run.
  resolveWorkflowAdoption: mock(() => Promise.reject(new Error('adoption not expected'))),
  WorkflowAdoptionError: class WorkflowAdoptionError extends Error {},
  assertAdoptionWorktreePolicy: realWorkflowAdoption.assertAdoptionWorktreePolicy,
}));
