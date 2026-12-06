import { describe, it, expect } from 'bun:test';
import { join } from 'path';
import { checkConfigFiles, checkCwdEnvIsolation } from './doctor-config';

describe('checkConfigFiles', () => {
  it('passes and names the resolved default assistant', async () => {
    const result = await checkConfigFiles(
      '/repo',
      async () => ({ assistant: 'codex' }),
      async () => []
    );
    expect(result.status).toBe('pass');
    expect(result.message).toContain('codex');
  });

  it('warns, listing every ignored key', async () => {
    const ignored = ["/repo/.archon/config.yaml: unknown key 'foo' is ignored", 'b'];
    const result = await checkConfigFiles(
      '/repo',
      async () => ({ assistant: 'codex' }),
      async () => ignored
    );
    expect(result.status).toBe('warn');
    expect(result.message).toContain("unknown key 'foo'");
  });

  it('fails with the loader message when assistants config is invalid', async () => {
    const result = await checkConfigFiles('/repo', async () => {
      throw new Error(
        "Invalid assistants config in '/repo/.archon/config.yaml': " +
          "'assistants.codex.modelReasoningEffort': expected minimal, low, medium, high, xhigh, max."
      );
    });
    expect(result.status).toBe('fail');
    expect(result.message).toContain('assistants.codex.modelReasoningEffort');
  });
});

describe('checkCwdEnvIsolation', () => {
  it('names the stripped files and keys', () => {
    const result = checkCwdEnvIsolation({
      cwd: '/repo',
      files: ['.env', '.env.local'],
      keys: ['LOCAL_KEY', 'OTHER_KEY', 'SECRET_KEY'],
    });
    expect(result).toEqual({
      label: 'Target repo .env',
      status: 'pass',
      message:
        `3 keys from ${join('/repo', '.env')}, ${join('/repo', '.env.local')} are kept out of runs, ` +
        "so the target repo's secrets cannot reach Archon's processes: LOCAL_KEY, OTHER_KEY, SECRET_KEY",
    });
  });

  it('skips when nothing was stripped', () => {
    expect(checkCwdEnvIsolation({ cwd: '/repo', files: [], keys: [] }).status).toBe('skip');
  });
});
