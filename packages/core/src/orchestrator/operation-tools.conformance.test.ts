// @archon-test-isolated
/**
 * The chat operation tools as a conformance surface: each fixture's input goes to the tool its
 * operation names, through the parser its schema builds (as every provider parses a call) and
 * its handler, and the outcome is read back from the reply's JSON envelope. A signed-in user's
 * call builds the tools for that user, as a chat turn does.
 */
import { nativeToolInputParser } from '@archon/provider-contract';
import type { NativeTool } from '@archon/providers/types';
import type { Refusal } from '../operations/operation';
import { runOperatorConformance, type SurfaceOutcome } from '../operations/operation.conformance';
import { operatorOperations } from '../operations/operator-operations';
import type { RunActor } from '../operations/run-authorization';
import { operationTools } from './operation-tools';
import { offSurfaceCliText } from './operation-tools.test-fixture';

async function callTool(
  tools: readonly NativeTool[],
  name: string,
  input: Record<string, unknown>
): Promise<SurfaceOutcome> {
  const tool = tools.find(candidate => candidate.name === name);
  if (tool === undefined) throw new Error(`No chat tool is named ${name}.`);
  const args = nativeToolInputParser(tool.inputSchema).parse(input);
  const { ok, refusal, ...result } = JSON.parse(await tool.handler(args)) as {
    ok: boolean;
    refusal: Refusal;
  };
  if (ok) return { ok: true, result };
  // A chat agent reads this message and may have no shell: it names inputs and operations.
  if (offSurfaceCliText(refusal.message)) {
    throw new Error(`Tool ${name} refused with CLI text: ${refusal.message}`);
  }
  return { ok: false, refusal };
}

runOperatorConformance(
  'chat',
  ({ deps, users }) => {
    const toolsFor = (actor: RunActor) =>
      operationTools(operatorOperations, deps, actor, 'chat_tool');
    const operatorTools = toolsFor({ kind: 'operator' });
    return {
      call: (name, input) => callTool(operatorTools, name, input),
      callAs: async (webIdentity, name, input) => {
        const user = await users.findUserByPlatformIdentity('web', webIdentity);
        if (user === null) throw new Error(`No user has the web identity ${webIdentity}.`);
        return callTool(toolsFor({ kind: 'user', userId: user.id }), name, input);
      },
    };
  },
  [],
  { signsIn: true, transcribed: true }
);
