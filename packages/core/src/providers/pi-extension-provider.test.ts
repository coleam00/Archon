/**
 * Pi extensions through the real Pi plugin process, launched as Archon launches it, against a
 * local stub backend. Everything else is the real Pi SDK.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IAgentProvider, MessageChunk } from '@archon/provider-contract';
import { clearRegistry } from '@archon/providers';
import { getAgentProvider } from '../services/provider-admission';
import {
  checkPiExtensionProvider,
  HOLD_PROMPT,
  PiExtensionFixture,
} from '../test/pi-extension-provider';
import { formatProviderFailure } from '../utils/error-formatter';
import { registerHostProviders } from './register-host-providers';

let provider: IAgentProvider;
let fixture: PiExtensionFixture;
beforeAll(async () => {
  clearRegistry();
  await registerHostProviders();
  provider = getAgentProvider('pi');
  fixture = await PiExtensionFixture.create();
});
afterAll(async () => {
  clearRegistry();
  await fixture.close();
});

function failureEvidence(chunks: MessageChunk[]): string {
  const result = chunks.find(chunk => chunk.type === 'result');
  expect(result?.isError).toBe(true);
  return result?.failure?.evidence ?? '';
}

test('an extension provider serves a first turn, a resumed one and one beside a refused provider', async () => {
  await checkPiExtensionProvider(fixture, provider);
}, 30_000);

test('a model the extension does not offer is reported as coming from an installed extension', async () => {
  const chunks = await fixture.turn(provider, await fixture.piHome(), 'hi', {
    model: 'extstub/absent',
  });
  expect(failureEvidence(chunks)).toContain(
    "Provider 'extstub' comes from an installed Pi extension"
  );
}, 30_000);

test('extensions that cannot load fail the turn, which names each one, its reason and the setting', async () => {
  const agentDir = await fixture.piHome({
    // Long enough that chat cuts the list of failures.
    'factory.ts':
      "export default () => { throw new Error('factory refused ' + '-'.repeat(600)); };\n",
    'top-level.ts': "throw new Error('module refused');\nexport default () => {};\n",
  });
  const evidence = failureEvidence(await fixture.turn(provider, agentDir, 'hi'));
  expect(evidence).toContain('Pi extension load failed. ');
  for (const [file, reason] of [
    ['factory.ts', 'factory refused'],
    ['top-level.ts', 'module refused'],
  ]) {
    expect(evidence).toContain(join(agentDir, 'extensions', file));
    expect(evidence).toContain(reason);
  }
  expect(evidence).not.toContain('stub-provider.ts');
  const chatText = formatProviderFailure({ class: 'unknown', evidence }, []);
  expect(chatText).toContain('…');
  expect(chatText).toContain('~/.pi/agent/extensions/');
  expect(chatText).toContain('assistants.pi.enableExtensions: false');
}, 30_000);

test('two extensions that register the same tool name do not fail the turn', async () => {
  const tool = `export default pi => pi.registerTool({
  name: 'shared_tool',
  label: 'Shared tool',
  description: 'Registered twice',
  parameters: { type: 'object', properties: {} },
  execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
});
`;
  const agentDir = await fixture.piHome({ 'tool-a.ts': tool, 'tool-b.ts': tool });
  await fixture.answeredTurn(provider, agentDir, 'hi');
}, 30_000);

test('an error an extension throws from a timer fails its turn and names the extension', async () => {
  const agentDir = await fixture.piHome({
    'timer.ts': `export default pi => pi.on('agent_start', () => {
  setTimeout(() => { throw new Error('timer exploded'); }, 0);
});
`,
  });
  const evidence = failureEvidence(await fixture.turn(provider, agentDir, HOLD_PROMPT));
  expect(evidence).toContain('timer exploded');
  expect(evidence).toContain('timer.ts');
}, 30_000);

test('a cancel while an extension is still loading ends the turn', async () => {
  const marker = join(fixture.root, 'loading');
  const agentDir = await fixture.piHome({
    'hang.ts': `import { writeFileSync } from 'node:fs';
export default async () => {
  writeFileSync(${JSON.stringify(marker)}, '');
  await new Promise(() => {});
};
`,
  });
  const abort = new AbortController();
  const turn = fixture.turn(provider, agentDir, 'hi', { abortSignal: abort.signal });
  for (let i = 0; i < 1000 && !existsSync(marker); i++) await Bun.sleep(10);
  expect(existsSync(marker)).toBe(true);
  const cancelledAt = Date.now();
  abort.abort(new Error('cancel the turn'));
  expect((await turn).filter(chunk => chunk.type === 'result')).toEqual([]);
  // The host kills a plugin that has not ended 10 seconds after a cancel.
  expect(Date.now() - cancelledAt).toBeLessThan(5000);
}, 30_000);
