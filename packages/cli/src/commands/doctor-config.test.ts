import { afterEach, beforeEach, describe, it, expect } from 'bun:test';
import { defaultPlatformPolicies } from '@archon/adapters/platform-policies';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { captureCommand } from '../test-support/command';
import { doctorCommand } from './doctor';
import { listPlugins } from './plugin-installed';
import {
  checkChatConfig,
  checkConfigFiles,
  checkCwdEnvIsolation,
  checkForgeConfig,
} from './doctor-config';

describe('checkConfigFiles', () => {
  it('passes and names the resolved default assistant', async () => {
    const result = await checkConfigFiles('/repo', async () => ({
      assistant: 'codex',
      ignored: [],
      errors: [],
    }));
    expect(result.status).toBe('pass');
    expect(result.message).toContain('codex');
  });

  it('warns, listing every ignored key', async () => {
    const result = await checkConfigFiles('/repo', async () => ({
      assistant: 'codex',
      ignored: ['/home/config.yaml: first-ignored-key', '/repo/config.yaml: second-ignored-key'],
      errors: [],
    }));
    expect(result.status).toBe('warn');
    expect(result.message).toContain('first-ignored-key');
    expect(result.message).toContain('second-ignored-key');
  });

  it('fails with the loader message, still listing the ignored keys of the file that loaded', async () => {
    const result = await checkConfigFiles('/repo', async () => ({
      ignored: ['/home/config.yaml: global-ignored-key'],
      errors: ["Invalid env config in '/repo/.archon/config.yaml': env.PORT: must be a string"],
    }));
    expect(result.status).toBe('fail');
    expect(result.message).toContain('env.PORT');
    expect(result.message).toContain('global-ignored-key');
  });

  describe('reading real files', () => {
    const roots = trackTempRoots();
    const priorHome = process.env.ARCHON_HOME;
    // The merge reads platform streaming defaults; these files configure none.
    beforeEach(() => setPlatformPolicies([]));
    afterEach(() => {
      if (priorHome === undefined) delete process.env.ARCHON_HOME;
      else process.env.ARCHON_HOME = priorHome;
    });

    function files(global: string, repo: string): string {
      const home = roots(mkdtempSync(join(tmpdir(), 'doctor-config-home-')));
      const project = roots(mkdtempSync(join(tmpdir(), 'doctor-config-repo-')));
      process.env.ARCHON_HOME = home;
      writeFileSync(join(home, 'config.yaml'), global);
      mkdirSync(join(project, '.archon'));
      writeFileSync(join(project, '.archon', 'config.yaml'), repo);
      return project;
    }

    it('lists the ignored keys of both files on every run', async () => {
      const project = files('globalTypoKey: 1\n', 'repoTypoKey: 1\n');
      for (const run of [1, 2]) {
        const result = await checkConfigFiles(project);
        expect({ run, status: result.status }).toEqual({ run, status: 'warn' });
        expect(result.message).toContain('globalTypoKey');
        expect(result.message).toContain('repoTypoKey');
      }
    });

    it("keeps a loaded file's ignored keys when the other file fails", async () => {
      const project = files('globalTypoKey: 1\n', 'env:\n  PORT: 3000\n');
      const result = await checkConfigFiles(project);
      expect(result.status).toBe('fail');
      expect(result.message).toContain('env.PORT');
      expect(result.message).toContain('globalTypoKey');
    });

    it('fails with the text that says where the removed Pi cap went', async () => {
      const project = files('assistants:\n  pi:\n    maxConcurrent: 2\n', '');
      const result = await checkConfigFiles(project);
      expect(result.status).toBe('fail');
      expect(result.message).toContain(
        'assistants.pi.maxConcurrent has been removed. Set concurrency.providers.pi in ~/.archon/config.yaml instead'
      );
    });

    it('names a streaming entry only when its platform is known to have no such setting', async () => {
      setPlatformPolicies([
        ...defaultPlatformPolicies,
        {
          id: 'streams',
          workspaceRetention: 'age-based',
          streaming: { defaultMode: 'batch', envVar: 'STREAMS_STREAMING_MODE' },
        },
      ]);
      const project = files(
        'streaming:\n  github: stream\n  streams: stream\n  not-installed: stream\n',
        ''
      );
      const result = await checkConfigFiles(project);
      expect(result.status).toBe('warn');
      expect(result.message).toContain('streaming.github');
      expect(result.message).not.toContain('streaming.streams');
      expect(result.message).not.toContain('streaming.not-installed');
    });
  });
});

describe('checkForgeConfig', () => {
  const roots = trackTempRoots();
  function home(config: string): string {
    const dir = roots(mkdtempSync(join(tmpdir(), 'doctor-forge-home-')));
    writeFileSync(join(dir, 'config.yaml'), config);
    return dir;
  }

  it('fails with the file and key of a forge setting every forge use refuses', async () => {
    const dir = home('forge:\n  hosts:\n    forge.example/git: github\n');
    const result = await checkForgeConfig({ ARCHON_HOME: dir });
    expect(result.status).toBe('fail');
    expect(result.message).toContain(join(dir, 'config.yaml'));
    expect(result.message).toContain('forge.hosts.forge.example/git: ');
  });

  it('passes a plain host key', async () => {
    const dir = home('forge:\n  hosts:\n    forge.example:8443: github\n');
    expect((await checkForgeConfig({ ARCHON_HOME: dir })).status).toBe('pass');
  });
});

describe('plugins the config runs, in doctor and plugin list', () => {
  const roots = trackTempRoots();

  it('are named with their command, and their arguments are never printed', async () => {
    const home = roots(mkdtempSync(join(tmpdir(), 'doctor-configured-plugins-')));
    const marker = 'marker-6956-s3cret';
    const command = process.execPath;
    const args = [`--token=${marker}`];
    writeFileSync(
      join(home, 'config.yaml'),
      JSON.stringify({
        forge: {
          plugins: [{ plugin: 'gitea', command, args }],
          hosts: { [`me:${marker}@b.example`]: { plugin: 'other', command, args } },
        },
        chat: {
          plugins: [
            { plugin: 'matrix', command, args },
            { plugin: 'bad', command: 'x' },
          ],
        },
      })
    );
    const env = { ARCHON_HOME: home };
    const results = [
      await captureCommand(env, () =>
        doctorCommand({
          checks: { forge: () => checkForgeConfig(env), chat: () => checkChatConfig(env) },
        })
      ),
      await captureCommand(env, () =>
        listPlugins({
          configPath: join(home, 'config.yaml'),
          pluginsDir: join(home, 'plugins'),
          archonVersion: '0.0.0',
          projectDir: home,
        })
      ),
    ];
    for (const { stdout, output } of results) {
      for (const identity of ['gitea', 'other', 'matrix', 'chat.plugins.1', command])
        expect(stdout).toContain(identity);
      expect(output).not.toContain(marker);
    }
  });
});

describe('checkCwdEnvIsolation', () => {
  it('names the stripped files and keys', () => {
    const result = checkCwdEnvIsolation({
      cwd: '/repo',
      files: ['.env', '.env.local'],
      keys: ['LOCAL_KEY', 'OTHER_KEY', 'SECRET_KEY'],
      installKeys: [],
      telemetryKeys: [],
    });
    expect(result).toEqual({
      label: 'Target repo .env',
      status: 'pass',
      message:
        `3 keys from ${join('/repo', '.env')}, ${join('/repo', '.env.local')} are kept out of runs, ` +
        "so the target repo's secrets cannot reach Archon's processes: LOCAL_KEY, OTHER_KEY, SECRET_KEY",
    });
  });

  it('names install-only keys as never loaded, not as stripped', () => {
    const result = checkCwdEnvIsolation({
      cwd: '/repo',
      files: ['.env'],
      keys: [],
      installKeys: ['ARCHON_HOME', 'GITHUB_APP_ID'],
      telemetryKeys: [],
    });
    expect(result.status).toBe('pass');
    expect(result.message).toBe(
      `ARCHON_HOME, GITHUB_APP_ID named in ${join('/repo', '.env')} only the install env sets; ` +
        "Archon never loads the repo's value"
    );
  });

  it('reports stripped, install-only and telemetry keys together', () => {
    const { message } = checkCwdEnvIsolation({
      cwd: '/repo',
      files: ['.env'],
      keys: ['API_KEY'],
      installKeys: ['ARCHON_HOME'],
      telemetryKeys: ['DO_NOT_TRACK'],
    });
    expect(message).toBe(
      `1 key from ${join('/repo', '.env')} is kept out of runs, so the target repo's secrets ` +
        "cannot reach Archon's processes: API_KEY. " +
        `ARCHON_HOME named in ${join('/repo', '.env')} only the install env sets; ` +
        "Archon never loads the repo's value. " +
        `DO_NOT_TRACK named in ${join('/repo', '.env')} cannot turn telemetry on or choose where ` +
        'it goes; set your own in ~/.archon/.env'
    );
  });

  it('skips when nothing was stripped', () => {
    expect(
      checkCwdEnvIsolation({
        cwd: '/repo',
        files: [],
        keys: [],
        installKeys: [],
        telemetryKeys: [],
      }).status
    ).toBe('skip');
  });
});
