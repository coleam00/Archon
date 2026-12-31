/**
 * What stored projects and their environment variables must read back as, on either engine.
 * The calling file supplies the database behind `db/connection`. On PostgreSQL its cases share
 * one database, so each case makes its own projects and looks only at those.
 */
import { expect, test } from 'bun:test';
import { getLogLevel, setLogLevel } from '@archon/paths';
import { assertTokenAbsent, captureOutput, errorText } from '@archon/paths/test-utils';
import {
  CodebaseNotFoundError,
  createCodebase,
  deleteCodebase,
  findCodebaseByDefaultCwd,
  findCodebaseByRepoUrl,
  getCodebase,
  updateCodebase,
} from '../db/codebases';
import { getDatabase } from '../db/connection';
import { deleteCodebaseEnvVar, getCodebaseEnvVars, setCodebaseEnvVar } from '../db/env-vars';
import type { Codebase } from '../schemas/codebase';

function uniqueName(): string {
  return `project-${crypto.randomUUID()}`;
}

/** A folder project: registering beside a repository without a URL runs git on its checkout. */
async function createFolder(): Promise<Codebase> {
  const name = uniqueName();
  return createCodebase({ name, default_cwd: `/projects/${name}`, kind: 'folder' });
}

async function insertRow(sql: string, params: unknown[]): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(`${sql} RETURNING id`, params);
  return rows[0].id;
}

export function projectStoreContract(): void {
  test('a project reads back with what was registered', async () => {
    const name = uniqueName();
    const registered = {
      name: `acme/${name}`,
      default_cwd: `/projects/${name}`,
      repository_url: `https://github.com/acme/${name}`,
      default_branch: 'develop',
      ai_assistant_type: 'codex',
      kind: 'repo',
    } as const;
    const full = await createCodebase(registered);
    expect(full).toMatchObject({ ...registered, storage_key: registered.name });
    expect(await getCodebase(full.id)).toEqual(full);
    expect(await findCodebaseByRepoUrl(registered.repository_url)).toEqual(full);
    expect(await findCodebaseByRepoUrl(`${registered.repository_url}-other`)).toBeNull();

    const bareName = uniqueName();
    const bare = await createCodebase({
      name: bareName,
      default_cwd: `/projects/${bareName}`,
    });
    expect(bare).toMatchObject({
      name: bareName,
      default_cwd: `/projects/${bareName}`,
      repository_url: null,
      default_branch: null,
      // The column defaults to an assistant, so null is what registration wrote.
      ai_assistant_type: null,
      kind: 'repo',
      storage_key: `_local/${bareName}`,
    });
    expect(await getCodebase(bare.id)).toEqual(bare);
  });

  test('the newest project with the same folder wins', async () => {
    const folder = `/projects/${uniqueName()}`;
    // Rows as an older version could leave them: registration refuses a second one at a folder.
    const insert = (cwd: string, createdAt: string): Promise<string> =>
      insertRow(
        'INSERT INTO remote_agent_codebases (name, default_cwd, created_at) VALUES ($1, $2, $3)',
        [uniqueName(), cwd, createdAt]
      );
    await insert(folder, '2001-01-01 00:00:00');
    const newer = await insert(folder, '2002-01-01 00:00:00');
    await insert(`${folder}-other`, '2003-01-01 00:00:00');

    expect((await findCodebaseByDefaultCwd(folder))?.id).toBe(newer);
    expect(await findCodebaseByDefaultCwd(`${folder}-unknown`)).toBeNull();
  });

  test('an update changes only the named fields', async () => {
    const name = uniqueName();
    const { id } = await createCodebase({
      name: `acme/${name}`,
      default_cwd: `/projects/${name}`,
      repository_url: `https://github.com/acme/${name}`,
      default_branch: 'main',
      ai_assistant_type: 'claude',
    });
    const { id: otherId } = await createFolder();
    await getDatabase().query(
      'UPDATE remote_agent_codebases SET updated_at = $1 WHERE id IN ($2, $3)',
      ['2000-01-01 00:00:00', id, otherId]
    );
    const read = async (projectId: string): Promise<Codebase> => {
      const row = await getCodebase(projectId);
      if (!row) throw new Error(`Project ${projectId} is gone`);
      return row;
    };
    const before = await read(id);
    const other = await read(otherId);

    await updateCodebase(before, {});
    expect(await read(id)).toEqual(before);

    await updateCodebase(before, { default_branch: 'develop' });
    const branched = await read(id);
    expect(branched).toEqual({
      ...before,
      default_branch: 'develop',
      updated_at: branched.updated_at,
    });
    expect(new Date(branched.updated_at).getTime()).toBeGreaterThan(
      new Date(before.updated_at).getTime()
    );

    const location = {
      default_cwd: `/moved/${name}`,
      repository_url: `https://github.com/acme/${name}-moved`,
    };
    // A structurally wider input type-checks; its `kind` is not an updatable field.
    const wider = { ...location, kind: 'folder' as const };
    await updateCodebase(before, wider);
    const moved = await read(id);
    expect(moved).toEqual({ ...branched, ...location, updated_at: moved.updated_at });

    expect(await read(otherId)).toEqual(other);
  });

  test('an update of an unknown project names it', async () => {
    const id = crypto.randomUUID();
    const error = await updateCodebase(
      { id, name: 'unknown' },
      { default_cwd: '/projects/unknown' }
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CodebaseNotFoundError);
    expect(error).toMatchObject({ codebaseId: id });
  });

  test('a deleted project is gone and its conversations and sessions no longer name it', async () => {
    const withChat = async () => {
      const project = await createFolder();
      const conversation = await insertRow(
        `INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, codebase_id)
         VALUES ('test', $1, $2)`,
        [crypto.randomUUID(), project.id]
      );
      const session = await insertRow(
        `INSERT INTO remote_agent_sessions (conversation_id, codebase_id, ai_assistant_type)
         VALUES ($1, $2, 'claude')`,
        [conversation, project.id]
      );
      return { project, conversation, session };
    };
    const named = async ({ conversation, session }: Awaited<ReturnType<typeof withChat>>) => ({
      conversation: (
        await getDatabase().query(
          'SELECT codebase_id FROM remote_agent_conversations WHERE id = $1',
          [conversation]
        )
      ).rows,
      session: (
        await getDatabase().query('SELECT codebase_id FROM remote_agent_sessions WHERE id = $1', [
          session,
        ])
      ).rows,
    });
    const deleted = await withChat();
    const kept = await withChat();

    await deleteCodebase(deleted.project.id);

    expect(await getCodebase(deleted.project.id)).toBeNull();
    expect(await named(deleted)).toEqual({
      conversation: [{ codebase_id: null }],
      session: [{ codebase_id: null }],
    });
    expect(await getCodebase(kept.project.id)).toEqual(kept.project);
    expect(await named(kept)).toEqual({
      conversation: [{ codebase_id: kept.project.id }],
      session: [{ codebase_id: kept.project.id }],
    });
  });
}

export function projectEnvVarContract(): void {
  test('setting a variable twice keeps the last value, and deleting one leaves the others', async () => {
    const { id } = await createFolder();
    const { id: otherId } = await createFolder();
    expect(await getCodebaseEnvVars(id)).toEqual({});

    await setCodebaseEnvVar(id, 'SHARED', 'first');
    await setCodebaseEnvVar(id, 'KEPT', 'kept');
    await setCodebaseEnvVar(otherId, 'SHARED', 'other');
    await setCodebaseEnvVar(id, 'SHARED', 'last');
    expect(await getCodebaseEnvVars(id)).toEqual({ SHARED: 'last', KEPT: 'kept' });
    expect(await getCodebaseEnvVars(otherId)).toEqual({ SHARED: 'other' });

    await deleteCodebaseEnvVar(id, 'SHARED');
    expect(await getCodebaseEnvVars(id)).toEqual({ KEPT: 'kept' });
    expect(await getCodebaseEnvVars(otherId)).toEqual({ SHARED: 'other' });
  });

  test("a variable's value reaches no log and no error", async () => {
    const { id } = await createFolder();
    // Not registered for masking, so the logger would print it if it were passed one.
    const value = crypto.randomUUID();
    const level = getLogLevel();
    const captured = captureOutput();
    try {
      setLogLevel('trace');
      await setCodebaseEnvVar(id, 'SECRET', value);
      // The foreign key refuses a variable of an unknown project.
      const refused = await setCodebaseEnvVar(crypto.randomUUID(), 'SECRET', value).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(Error);
      captured.record(errorText(refused));
    } finally {
      setLogLevel(level);
      captured.restore();
    }
    // Proves the capture saw the store's own lines.
    expect(captured.text(['log'])).toContain('db.env_var_set_completed');
    assertTokenAbsent(captured, value, 'setting a variable');
  });
}
