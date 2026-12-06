import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isPathInside } from '@archon/paths';
import type { WorkflowStoreHarness } from '@archon/workflows/store-conformance';
import { commit, createFileWorkflowStore } from '@archon/workflows/file-store';
import type { IWorkflowHostStore } from '@archon/core/workflows/host-store';
import type { User } from '@archon/core/schemas/user';
import type { Codebase } from '@archon/core/schemas/codebase';
import { defaultCwdKey, isSameDefaultCwd } from '@archon/core/utils/codebase-path';

const unsupported = async (): Promise<never> => {
  throw new Error('Unsupported test-store operation');
};

export function createInMemoryWorkflowHostStore(): IWorkflowHostStore {
  const codebases = new Map<string, Codebase>();
  const users = new Map<string, User>();
  const identities = new Map<string, string>();
  return {
    codebases: {
      getCodebase: async id => codebases.get(id) ?? null,
      listCodebases: async () => [...codebases.values()],
      listCodebaseClaims: async () => [...codebases.values()],
      findCodebaseByDefaultCwd: async cwd =>
        [...codebases.values()].find(row => isSameDefaultCwd(row.default_cwd, cwd)) ?? null,
      findCodebaseByPathPrefix: async cwd =>
        [...codebases.values()]
          .filter(row =>
            isPathInside(defaultCwdKey(row.default_cwd), defaultCwdKey(cwd), {
              includeRoot: true,
              lexical: true,
            })
          )
          .sort((a, b) => resolve(b.default_cwd).length - resolve(a.default_cwd).length)[0] ?? null,
      findCodebaseByName: async name =>
        [...codebases.values()].find(row => row.name === name) ?? null,
      findCodebaseByRepoUrl: async url =>
        [...codebases.values()].find(row => row.repository_url === url) ?? null,
      removeUnregisteredCheckout: unsupported,
      createCodebase: async (
        input
      ): ReturnType<IWorkflowHostStore['codebases']['createCodebase']> => {
        const row: Codebase = {
          id: randomUUID(),
          name: input.name,
          default_cwd: input.default_cwd,
          repository_url: input.repository_url ?? null,
          default_branch: input.default_branch ?? null,
          ai_assistant_type: input.ai_assistant_type ?? null,
          kind: input.kind ?? 'repo',
          commands: {},
          created_at: new Date(),
          updated_at: new Date(),
        };
        codebases.set(row.id, row);
        return structuredClone(row);
      },
      updateCodebase: async (
        target,
        input
      ): ReturnType<IWorkflowHostStore['codebases']['updateCodebase']> => {
        Object.assign(codebases.get(target.id) ?? {}, input);
      },
      getCodebaseCommands: async id => structuredClone(codebases.get(id)?.commands ?? {}),
      updateCodebaseCommands: async (
        id,
        commands
      ): ReturnType<IWorkflowHostStore['codebases']['updateCodebaseCommands']> => {
        const row = codebases.get(id);
        if (!row) throw new Error('Codebase missing');
        row.commands = structuredClone(commands);
      },
    },
    users: {
      getUserById: async id => structuredClone(users.get(id) ?? null),
      findOrCreateUserByPlatformIdentity: async (
        platform,
        id,
        displayName
      ): ReturnType<IWorkflowHostStore['users']['findOrCreateUserByPlatformIdentity']> => {
        const key = JSON.stringify([platform, id]);
        const existing = identities.get(key);
        if (existing) {
          const user = users.get(existing);
          if (!user) throw new Error('Identity names a missing user');
          return structuredClone(user);
        }
        const user: User = {
          id: randomUUID(),
          display_name: displayName ?? null,
          email: null,
          role: 'member',
          created_at: new Date(),
          updated_at: new Date(),
        };
        identities.set(key, user.id);
        users.set(user.id, user);
        return structuredClone(user);
      },
    },
    conversations: { getConversationById: unsupported, updateConversation: unsupported },
    messages: { addMessage: unsupported },
    isolation: {
      getById: unsupported,
      create: unsupported,
      updateStatus: unsupported,
      withWorktreeRegistration: unsupported,
      markWorktreeDestroyed: unsupported,
      updateMetadata: unsupported,
      countActiveByCodebase: unsupported,
      findActiveByWorkflow: unsupported,
      listByCodebase: async () => [],
      listActive: async () => [],
      findLatestByCodebaseAndWorkingPath: async () => null,
    },
  };
}

export type ScratchWorkflowStore = Awaited<ReturnType<typeof createFileWorkflowStore>> &
  Pick<WorkflowStoreHarness, 'backdate'>;

/**
 * The file store on a scratch directory, reading codebases from `records`, so CLI tests run
 * against a real store and its admission. `track` removes the directory after the test.
 */
export async function createScratchWorkflowStore(
  track: (root: string) => string,
  records: IWorkflowHostStore = createInMemoryWorkflowHostStore()
): Promise<ScratchWorkflowStore> {
  const root = track(await mkdtemp(join(tmpdir(), 'cli-workflow-store-')));
  const store = await createFileWorkflowStore({
    root,
    getCodebase: id => records.codebases.getCodebase(id),
  });
  return Object.assign(store, {
    backdate: ((id, dates) =>
      commit(root, [id], async runs => {
        const run = runs.get(id);
        if (!run) throw new Error(`Run missing: ${id}`);
        Object.assign(run, dates);
        return { result: undefined, changes: { runs: [{ run }] } };
      })) satisfies WorkflowStoreHarness['backdate'],
  });
}
