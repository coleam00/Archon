import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { input } from '@archon/script-api';
import { trackTempRoots } from '@archon/paths/test-utils';
import { deliverNodeEnvironment, envStringTooLarge } from './env-delivery';
import { ENV_FILES_KEY } from './exec-environment';
import type { ExecInputSource } from './exec-input-validation';
import { inputEnvKey } from './schemas/node-bindings';

const track = trackTempRoots();
const scratch = (): string => track(mkdtempSync(join(tmpdir(), 'archon-env-delivery-')));

const LIMIT = 131_072;
/** A value whose `INPUTS_BIG=<value>` entry, NUL included, is one byte over the limit. */
const BIG = 'x'.repeat(LIMIT - 'INPUTS_BIG='.length);
const names = new Map([['INPUTS_BIG', 'big']]);
const bun = (text: string): ExecInputSource => ({ text, label: 'script', runtime: 'bun' });

function deliver(bag: NodeJS.ProcessEnv, source: ExecInputSource, scratchDir?: string) {
  return deliverNodeEnvironment(
    { [ENV_FILES_KEY]: '{}', ...bag },
    { nodeId: 'n', source, names, scratchDir }
  );
}

describe('envStringTooLarge', () => {
  it('counts KEY=value and its NUL in UTF-8 bytes', () => {
    expect(envStringTooLarge('INPUTS_BIG', BIG.slice(1))).toBe(false);
    expect(envStringTooLarge('INPUTS_BIG', BIG)).toBe(true);
    // 'é' is two bytes: half as many characters reach the same size.
    const half = 'é'.repeat((LIMIT - 'K='.length) / 2);
    expect(envStringTooLarge('K', half.slice(1))).toBe(false);
    expect(envStringTooLarge('K', half)).toBe(true);
  });
});

describe('deliverNodeEnvironment', () => {
  it('keeps a value under the limit inline', async () => {
    const env = await deliver({ INPUTS_SMALL: 'v' }, bun(''), scratch());
    expect(env).toEqual({ [ENV_FILES_KEY]: '{}', INPUTS_SMALL: 'v' });
  });

  it('delivers an oversized value the body does not read as a file, whole', async () => {
    const dir = scratch();
    const env = await deliver({ INPUTS_BIG: BIG, INPUTS_SMALL: 'v' }, bun('emit(1)'), dir);
    const file = join(dir, 'archon-env', 'INPUTS_BIG');
    expect(env).toEqual({
      INPUTS_BIG: '',
      INPUTS_SMALL: 'v',
      [ENV_FILES_KEY]: JSON.stringify({ INPUTS_BIG: file }),
    });
    expect(readFileSync(file, 'utf8')).toBe(BIG);
  });

  it('delivers an oversized engine value, such as the user message, the same way', async () => {
    const dir = scratch();
    const env = await deliver(
      { USER_MESSAGE: BIG },
      { text: 'echo ok', label: 'bash', runtime: 'sh' },
      dir
    );
    expect(env.USER_MESSAGE).toBe('');
    expect(readFileSync(join(dir, 'archon-env', 'USER_MESSAGE'), 'utf8')).toBe(BIG);
  });

  it.each([
    ['sh', 'echo ok\necho "${#INPUTS_BIG}"', 'bash line 2'],
    ['uv', "import os\nprint(len(os.environ['INPUTS_BIG']))", 'script line 2'],
    ['bun', 'console.log(process.env.INPUTS_BIG.length)', 'script line 1'],
  ] as const)('refuses a literal %s read before writing anything', async (runtime, text, at) => {
    const dir = scratch();
    const label = runtime === 'sh' ? 'bash' : 'script';
    const refused = deliver({ INPUTS_BIG: BIG }, { text, label, runtime }, dir);
    await expect(refused).rejects.toThrow(
      `Node 'n' (${at}) reads input 'big' (INPUTS_BIG) from the environment, but the value ` +
        `is ${String(BIG.length)} bytes and Linux refuses an environment string over ${String(LIMIT)} bytes. ` +
        `The engine delivers it as the file ${join(dir, 'archon-env', 'INPUTS_BIG')}`
    );
    expect(existsSync(join(dir, 'archon-env'))).toBe(false);
  });

  it('refuses a literal shell read of an oversized engine value', async () => {
    const source: ExecInputSource = { text: 'echo "$USER_MESSAGE"', label: 'bash', runtime: 'sh' };
    await expect(deliver({ USER_MESSAGE: BIG }, source, scratch())).rejects.toThrow(
      "reads 'USER_MESSAGE' from the environment"
    );
  });

  it('accepts input() reads, literal or computed', async () => {
    const literal = "import { input } from 'archon:script';\nconsole.log(input('big'));";
    const computed = "import { input } from 'archon:script';\nconst n = 'big';\ninput(n);";
    for (const text of [literal, computed]) {
      const env = await deliver({ INPUTS_BIG: BIG }, bun(text), scratch());
      expect(env.INPUTS_BIG).toBe('');
    }
  });

  it('throws when there is no scratch directory to deliver into', async () => {
    await expect(deliver({ INPUTS_BIG: BIG }, bun(''))).rejects.toThrow(
      "Node 'n': INPUTS_BIG is too large for the environment"
    );
  });
});

// archon:script copies the engine's key folding and the ARCHON_ENV_FILES name; this holds
// the copy to the engine's.
describe('input() conformance', () => {
  it('reads a delivered value from its file and an inline value from the environment', async () => {
    const big = `${BIG}-tail`;
    const env = await deliverNodeEnvironment(
      { [ENV_FILES_KEY]: '{}', [inputEnvKey('big-one')]: big, [inputEnvKey('small')]: 'v' },
      { nodeId: 'n', source: bun(''), names: new Map(), scratchDir: scratch() }
    );
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      expect(input('big-one')).toBe(big);
      expect(input('small')).toBe('v');
    } finally {
      for (const key of Object.keys(env)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});
