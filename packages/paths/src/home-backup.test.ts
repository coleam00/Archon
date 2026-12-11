import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { classifyHomeEntry, HOME_ENTRIES, homeBackupSources } from './home-backup';
import * as envLoader from './env-loader';
import * as homePaths from './home-paths';
import * as serverDiscovery from './server-discovery';

const home = join(tmpdir(), 'archon-home-backup-classification');
const previous = process.env.ARCHON_HOME;
afterEach(() => {
  if (previous === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = previous;
});

describe('the home backup classification', () => {
  test('classifies every entry the home getters name directly under the home', () => {
    process.env.ARCHON_HOME = home;
    const getters = { ...homePaths, ...serverDiscovery, ...envLoader };
    const named = Object.entries(getters).flatMap(([name, value]) => {
      if (!name.startsWith('get') || typeof value !== 'function' || value.length > 0) return [];
      const path: unknown = (value as () => unknown)();
      return typeof path === 'string' && dirname(path) === home
        ? [path.slice(home.length + 1)]
        : [];
    });
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter(entry => classifyHomeEntry(entry).backup === 'unclassified')).toEqual([]);
  });

  test('a name it does not know is unclassified, and a skipped family is skipped', () => {
    expect(classifyHomeEntry('bindings-backup-1205').backup).toBe('unclassified');
    expect(classifyHomeEntry('telemetry-started-cli').backup).toBe('skip');
    expect(classifyHomeEntry('toString').backup).toBe('unclassified');
  });

  test('the secret files are the env file, the credential key, the web push keys and the App key file', () => {
    const sources = homeBackupSources(home, { GITHUB_APP_PRIVATE_KEY_PATH: '/keys/app.pem' });
    expect(sources.filter(source => source.secret).map(source => source.name)).toEqual([
      '.env',
      'credential-key',
      'web-push-vapid.json',
      'GITHUB_APP_PRIVATE_KEY_PATH',
    ]);
    expect(HOME_ENTRIES['archon.db'].backup).toBe('database');
  });

  test('an App key file is stored at its place in the home, or under external/ with its path', () => {
    const appKey = (path: string) =>
      homeBackupSources(home, { GITHUB_APP_PRIVATE_KEY_PATH: path }).find(
        source => source.name === 'GITHUB_APP_PRIVATE_KEY_PATH'
      );
    expect(appKey(join(home, 'github-app', 'key.pem'))).toEqual({
      name: 'GITHUB_APP_PRIVATE_KEY_PATH',
      path: join(home, 'github-app', 'key.pem'),
      kind: 'file',
      secret: true,
      stored: join('github-app', 'key.pem'),
    });
    expect(appKey('/keys/app.pem')).toMatchObject({
      stored: join('external', 'GITHUB_APP_PRIVATE_KEY_PATH', 'app.pem'),
      originalPath: '/keys/app.pem',
    });
  });

  test('no App key entry when the env names none', () => {
    expect(homeBackupSources(home, {}).map(source => source.name)).not.toContain(
      'GITHUB_APP_PRIVATE_KEY_PATH'
    );
  });
});
