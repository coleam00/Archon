// @archon-test-isolated
/**
 * The operator operations over MCP at `/mcp`, through the server's gate: the attention
 * operations through their `attention_*` tools and the rest of the table through `operate`,
 * read back from the tool result as a client reads it. The own fixtures are what only this
 * transport carries: who may call, the tool list, the legacy fallback, the skill, and an
 * operator's walk through one ask.
 */
import { expect, test } from 'bun:test';
import { askIdOfRef, askItemRef } from '@archon/workflows/attention-item-refs';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import {
  runOperatorConformance,
  type ConformanceHost,
} from '@archon/core/operations/operation.conformance';
import { operationNames } from '@archon/core/operations/operation';
import { operatorOperations } from '@archon/core/operations/operator-operations';
import { DEFAULT_WEB_AUTH_HEADER } from '../auth/config';
import { MCP_SKILL_NAME } from '../mcp/mcp-skill';
import { mcpAnswer, mcpRequest, mcpSurface, operatorApp } from '../test-support/operation-surface';

/** Who may call `/mcp`: only a live named token. */
function mcpCallers(host: ConformanceHost): void {
  const list = (headers: Record<string, string>) =>
    mcpRequest(operatorApp(host.deps), 'tools/list', {}, headers);

  test('a call without a token is refused 401 with a Bearer challenge', async () => {
    const response = await list({});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer');
  });

  test('a revoked token is refused 401', async () => {
    const { createOperatorToken, revokeOperatorToken } = await import(
      '@archon/core/db/operator-tokens'
    );
    const { id, token } = await createOperatorToken('revoked-mcp');
    await revokeOperatorToken(id);
    expect((await list({ authorization: `Bearer ${token}` })).status).toBe(401);
  });

  test('a signed-in user without a token is refused 401', async () => {
    expect((await list({ [DEFAULT_WEB_AUTH_HEADER]: 'signed-in-user' })).status).toBe(401);
  });
}

/** What a client sees of the server: the seven tools, the legacy fallback, the skill. */
function mcpCatalog(host: ConformanceHost): void {
  async function bearer(): Promise<Record<string, string>> {
    const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
    return { authorization: `Bearer ${(await createOperatorToken('catalog')).token}` };
  }

  test('tools/list lists the seven tools with their hints, and operate names every operation', async () => {
    const answer = await mcpAnswer(
      await mcpRequest(operatorApp(host.deps), 'tools/list', {}, await bearer())
    );
    const tools = (answer.result as { tools: Record<string, unknown>[] }).tools;
    const hints = Object.fromEntries(tools.map(tool => [tool.name, tool.annotations]));
    expect(hints).toEqual({
      attention_wait: { readOnlyHint: true, destructiveHint: false },
      attention_list: { readOnlyHint: true, destructiveHint: false },
      attention_get: { readOnlyHint: true, destructiveHint: false },
      attention_claim: { readOnlyHint: false, destructiveHint: false },
      attention_release: { readOnlyHint: false, destructiveHint: false },
      attention_answer: { readOnlyHint: false, destructiveHint: true },
      operate: { readOnlyHint: false, destructiveHint: true },
    });
    const wait = tools.find(tool => tool.name === 'attention_wait');
    expect(wait?.inputSchema).toMatchObject({
      properties: { after: expect.any(Object), timeout: expect.any(Object) },
      required: ['after'],
    });
    const operate = tools.find(tool => tool.name === 'operate');
    for (const name of operationNames(operatorOperations))
      expect(operate?.description).toContain(`- ${name}: `);
  });

  test('a client that still sends initialize is served by the stateless fallback', async () => {
    const app = operatorApp(host.deps);
    const legacy = async (body: Record<string, unknown>) =>
      mcpAnswer(
        await app.request('/mcp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(await bearer()),
          },
          body: JSON.stringify({ jsonrpc: '2.0', ...body }),
        })
      );
    const initialized = await legacy({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy', version: '1' },
      },
    });
    expect(initialized.result).toMatchObject({ serverInfo: { name: 'archon' } });
    const listed = await legacy({
      id: 2,
      method: 'tools/call',
      params: { name: 'attention_list', arguments: {} },
    });
    expect(listed.result).toMatchObject({
      isError: false,
      structuredContent: { ok: true, cursor: expect.any(String) },
    });
  });

  test('the skills extension serves the attention skill and its operations reference', async () => {
    const app = operatorApp(host.deps);
    const listed = await mcpAnswer(await mcpRequest(app, 'skills/list', {}, await bearer()));
    const skills = (listed.result as { skills: { uri: string; frontmatter: { name: string } }[] })
      .skills;
    expect(skills.map(skill => skill.frontmatter.name)).toEqual([MCP_SKILL_NAME]);
    const reference = skills[0]?.uri.replace(/SKILL\.md$/, 'references/operations.md') ?? '';
    const read = await mcpAnswer(
      await mcpRequest(app, 'resources/read', { uri: reference }, await bearer())
    );
    const { text } = (read.result as { contents: { text: string }[] }).contents[0] ?? {};
    for (const name of operationNames(operatorOperations)) expect(text).toContain(`## ${name}`);
  });
}

/**
 * An operator's walk through one ask with one token: wait from a cursor an earlier request
 * returned, get, claim, release, claim again, answer. Each step that records someone records the token's
 * name, and the answer records that it came through MCP.
 */
function mcpAttentionWalk(host: ConformanceHost): void {
  test('wait, get, claim, release and answer with one token record its operator', async () => {
    const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
    const { token } = await createOperatorToken('walker');
    const app = operatorApp(host.deps);
    const tool = async (name: string, args: Record<string, unknown>) => {
      const answer = await mcpAnswer(
        await mcpRequest(
          app,
          'tools/call',
          { name, arguments: args },
          { authorization: `Bearer ${token}` }
        )
      );
      return (answer.result as { structuredContent: Record<string, unknown> }).structuredContent;
    };

    const { cursor } = (await tool('attention_list', { project: 'conformance' })) as {
      cursor: string;
    };
    const run = await host.store.createWorkflowRun({
      workflow_name: 'plan',
      user_message: '',
      codebase_id: host.codebaseId,
      item_key: 'mcp-walk',
    });
    await host.store.claimPendingWorkflowRun(run.id);
    await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
      asks: [
        {
          question: 'Ship it?',
          context: 'An MCP operator walks one ask.',
          options: [
            { id: 'ship', does: 'Ship it.', cost: 'None.' },
            { id: 'hold', does: 'Hold it.', cost: 'It waits.' },
          ],
          recommendation: { option: 'ship', why: 'It is green.' },
          artifacts: [],
        },
      ],
    });
    const ask = (await host.store.listOpenItemAsks()).find(
      entry => !isAttentionDegraded(entry) && entry.runId === run.id
    );
    if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
    const ref = askItemRef(ask.id);

    const waited = await tool('attention_wait', {
      after: cursor,
      timeout: 5,
      project: 'conformance',
    });
    expect(waited).toMatchObject({ ok: true, outcome: 'changed' });
    expect((waited.open as string[]).includes(ref)).toBe(true);

    expect(await tool('attention_get', { ref })).toMatchObject({ ok: true });
    const claim = { ok: true, claim: { by: { declared: 'walker' } }, renewed: false };
    expect(await tool('attention_claim', { ref })).toMatchObject(claim);
    // Given up and taken again: a release frees it, so the next claim is a new one.
    expect(await tool('attention_release', { ref })).toMatchObject({ ok: true, unchanged: false });
    expect(await tool('attention_claim', { ref })).toMatchObject(claim);
    expect(await tool('attention_answer', { ref, choose: ['ship'] })).toMatchObject({ ok: true });
    expect((await host.store.getItemAsk(askIdOfRef(ref) ?? ''))?.closed).toMatchObject({
      as: 'answered',
      act: { by: { declared: 'walker' }, via: 'mcp' },
    });
  });
}

runOperatorConformance(
  'MCP',
  ({ deps }) => mcpSurface(operatorApp(deps)),
  [mcpCallers, mcpCatalog, mcpAttentionWalk],
  { namesOperator: true, transcribed: true }
);
