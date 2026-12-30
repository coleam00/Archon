/**
 * The node-session operation's conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, chat tools) runs them through its own transport, from `runOperatorConformance`,
 * and must return the same result, or the same refusal, for the same input. The install's
 * conversations are private (its `distinctUsers` is true), so a surface that signs a user in
 * shows who may reset which scope.
 */
import { describe, expect, test } from 'bun:test';
import type { NodeSessionResetRefusal } from './node-session-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { signedIn } from './operator-permissions.conformance';

/** The node-session operation's fixtures, over the install `host` opens. */
export function nodeSessionConformance(host: ConformanceHost): void {
  describe('node-session reset', () => {
    const { call } = host;

    let workflows = 0;
    /** A workflow name no other case saves sessions under. */
    const newWorkflow = (): string => {
      workflows += 1;
      return `sessions-${String(workflows)}`;
    };

    /** A saved session of `node` of `workflow` in `scope`. */
    async function saved(workflow: string, scope: string, node = 'plan'): Promise<void> {
      const { upsertWorkflowNodeSession } = await import('../db/workflow-node-sessions');
      await upsertWorkflowNodeSession({
        workflow_name: workflow,
        node_id: node,
        scope_key: scope,
        provider: 'claude',
        model: null,
        provider_session_id: `${workflow}-${scope}-${node}`,
        last_run_id: null,
      });
    }

    async function nodesIn(workflow: string, scope: string): Promise<string[]> {
      const { listWorkflowNodeSessions } = await import('../db/workflow-node-sessions');
      const rows = await listWorkflowNodeSessions({ workflow_name: workflow, scope_key: scope });
      return rows.map(row => row.node_id).sort();
    }

    let conversations = 0;
    /** A conversation on `platform`, owned by the user `webIdentity` names when given. */
    async function conversation(platform: string, webIdentity?: string): Promise<string> {
      conversations += 1;
      const id = `sessions-conversation-${String(conversations)}`;
      const owner =
        webIdentity === undefined
          ? undefined
          : await host.users.findUserByPlatformIdentity('web', webIdentity);
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query(
        'INSERT INTO remote_agent_conversations (id, platform_type, platform_conversation_id, user_id) VALUES ($1, $2, $1, $3)',
        [id, platform, owner?.id ?? null]
      );
      return id;
    }

    const reset = (workflow: string, scope: string, extra: object = {}): SurfaceOutcome => ({
      ok: true,
      result: { workflow, scope, node: null, deleted: 1, ...extra },
    });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: NodeSessionResetRefusal['code']): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String) },
    });

    test('the operator resets one scope, or one node in it, and leaves the other scopes', async () => {
      const workflow = newWorkflow();
      await saved(workflow, 'scope-a');
      await saved(workflow, 'scope-a', 'build');
      await saved(workflow, 'scope-b');
      expect(await call('nodeSessionReset', { workflow, scope: 'scope-a', node: 'build' })).toEqual(
        reset(workflow, 'scope-a', { node: 'build' })
      );
      expect(await nodesIn(workflow, 'scope-a')).toEqual(['plan']);
      expect(await call('nodeSessionReset', { workflow, scope: 'scope-a' })).toEqual(
        reset(workflow, 'scope-a')
      );
      expect(await nodesIn(workflow, 'scope-a')).toEqual([]);
      expect(await nodesIn(workflow, 'scope-b')).toEqual(['plan']);
    });

    test('the operator resets every scope only when it asks for every scope', async () => {
      const workflow = newWorkflow();
      await saved(workflow, 'scope-a');
      await saved(workflow, 'scope-b');
      for (const input of [
        { workflow },
        { workflow, scope: 'scope-a', allScopes: true },
        { workflow, allScopes: false },
      ])
        expect(await call('nodeSessionReset', input)).toEqual(refused('input_invalid'));
      expect(await nodesIn(workflow, 'scope-a')).toEqual(['plan']);
      expect(await call('nodeSessionReset', { workflow, allScopes: true })).toEqual({
        ok: true,
        result: { workflow, scope: null, node: null, deleted: 2 },
      });
      expect(await nodesIn(workflow, 'scope-b')).toEqual([]);
    });

    if (!host.signsIn) return;

    test('a signed-in user resets a conversation they may reach, and no other, nor every scope', async () => {
      const member = await signedIn(host, 'member');
      const other = await signedIn(host, 'member');
      const admin = await signedIn(host, 'admin');
      const own = await conversation('web', member);
      const foreign = await conversation('web', other);
      const team = await conversation('slack');
      const workflow = newWorkflow();
      for (const scope of [own, foreign, team]) await saved(workflow, scope);

      expect(await host.callAs(member, 'nodeSessionReset', { workflow, scope: own })).toEqual(
        reset(workflow, own)
      );
      // A chat platform's conversation keeps that platform's access model.
      expect(await host.callAs(member, 'nodeSessionReset', { workflow, scope: team })).toEqual(
        reset(workflow, team)
      );
      // Another user's conversation reads as missing, as one that does not exist does.
      for (const scope of [foreign, 'no-such-conversation'])
        expect(await host.callAs(member, 'nodeSessionReset', { workflow, scope })).toEqual(
          refused('unknown_scope')
        );
      // An admin reaches no other user's conversation either, and no caller every scope.
      expect(await host.callAs(admin, 'nodeSessionReset', { workflow, scope: foreign })).toEqual(
        refused('unknown_scope')
      );
      for (const caller of [member, admin])
        expect(
          await host.callAs(caller, 'nodeSessionReset', { workflow, allScopes: true })
        ).toEqual(refused('not_permitted'));
      expect(await nodesIn(workflow, foreign)).toEqual(['plan']);
    });
  });
}
