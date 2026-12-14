import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  envFileBackupSources,
  classifyHomeEntry,
  HOME_ENTRIES,
  homeBackupSources,
} from './home-backup';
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

  test('the secret home files are the env file, the credential key and the web push keys', () => {
    expect(
      homeBackupSources(home)
        .filter(source => source.secret)
        .map(source => source.name)
    ).toEqual(['.env', 'credential-key', 'web-push-vapid.json']);
    expect(HOME_ENTRIES['archon.db'].backup).toBe('database');
  });

  test('an App key file is stored at its place in the home, or under external/ with its path', () => {
    const appKey = (path: string) =>
      envFileBackupSources(home, { GITHUB_APP_PRIVATE_KEY_PATH: path })[0];
    expect(appKey(join(home, 'github-app', 'key.pem'))).toEqual({
      name: 'GITHUB_APP_PRIVATE_KEY_PATH',
      path: join(home, 'github-app', 'key.pem'),
      kind: 'file',
      secret: true,
      stored: join('github-app', 'key.pem'),
    });
    const outside = join(tmpdir(), 'keys', 'app.pem');
    expect(appKey(outside)).toMatchObject({
      secret: true,
      stored: join('external', 'GITHUB_APP_PRIVATE_KEY_PATH', 'app.pem'),
      originalPath: outside,
    });
  });

  test('an inline App key wins over a key file, as at runtime, and is held by value', () => {
    expect(
      envFileBackupSources(home, {
        GITHUB_APP_PRIVATE_KEY: 'inline-pem',
        GITHUB_APP_PRIVATE_KEY_PATH: join(tmpdir(), 'stale.pem'),
      })
    ).toEqual([
      {
        name: 'GITHUB_APP_PRIVATE_KEY',
        kind: 'file',
        secret: true,
        stored: join('external', 'GITHUB_APP_PRIVATE_KEY'),
        contents: 'inline-pem',
      },
    ]);
    expect(envFileBackupSources(home, { GITHUB_APP_PRIVATE_KEY: ' ' })).toEqual([]);
    expect(envFileBackupSources(home, {})).toEqual([]);
  });

  test('the event-sources file ARCHON_WEBHOOK_SOURCES names is held, in the home or outside it', () => {
    const sources = (path: string) =>
      envFileBackupSources(home, { ARCHON_WEBHOOK_SOURCES: path })[0];
    expect(sources(join(home, 'event-sources.json'))).toEqual({
      name: 'ARCHON_WEBHOOK_SOURCES',
      path: join(home, 'event-sources.json'),
      kind: 'file',
      secret: true,
      stored: 'event-sources.json',
    });
    const outside = join(tmpdir(), 'host', 'sources.json');
    expect(sources(outside)).toMatchObject({
      stored: join('external', 'ARCHON_WEBHOOK_SOURCES', 'sources.json'),
      originalPath: outside,
    });
  });
});
