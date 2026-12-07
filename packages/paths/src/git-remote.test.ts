import { describe, expect, test } from 'bun:test';
import { parseGitRemote, type GitRemote } from './git-remote';

describe('parseGitRemote', () => {
  test.each<[string, Partial<GitRemote>]>([
    [
      'https://github.com/acme/app.git',
      { form: 'https', host: 'github.com', port: undefined, segments: ['acme', 'app'] },
    ],
    [
      'http://Git.Example.com:8080/acme/app/',
      { form: 'http', host: 'git.example.com', port: 8080 },
    ],
    ['https://github.com:443/acme/app', { host: 'github.com', port: 443 }],
    [
      'ssh://git@Git.Example.com:02222/app.git',
      { host: 'git.example.com', port: 2222, authority: 'Git.Example.com:02222' },
    ],
    [
      'git@github.com:acme/app.git',
      { form: 'scp', sshUser: 'git', host: 'github.com', path: 'acme/app.git' },
    ],
    [
      'deploy@github.com:acme/app.git',
      { form: 'scp', sshUser: 'deploy', segments: ['acme', 'app'] },
    ],
    ['gh-work:acme/app', { form: 'scp', sshUser: undefined, host: 'gh-work' }],
    [
      'ssh://deploy:secret@git.example.com:2222/group/sub/app.git',
      {
        form: 'ssh',
        sshUser: 'deploy',
        port: 2222,
        authority: 'git.example.com:2222',
        segments: ['group', 'sub', 'app'],
      },
    ],
    ['git://git.example.com/acme/app.git', { form: 'git', sshUser: undefined }],
    ['https://user:token@github.com/acme/app', { sshUser: undefined, path: 'acme/app' }],
    ['git@[::1]:acme/app', { host: '[::1]', segments: ['acme', 'app'] }],
    ['git@host:acme/my app.git', { path: 'acme/my app.git', segments: ['acme', 'my app'] }],
    ['https://github.com/acme/app?tab=readme', { path: 'acme/app', segments: ['acme', 'app'] }],
    [
      'ssh://git@git.example.com:2222/team/app#staging.git',
      { path: 'team/app#staging.git', segments: ['team', 'app#staging'] },
    ],
    [
      'git+ssh://git@git.example.com/team/app?v2.git',
      { path: 'team/app?v2.git', segments: ['team', 'app?v2'] },
    ],
    ['git://git.example.com/team/app#x', { path: 'team/app#x', segments: ['team', 'app#x'] }],
    [
      'ftp://git.example.com/team/app#x.git',
      { path: 'team/app#x.git', segments: ['team', 'app#x'] },
    ],
    ['ftps://git.example.com/team/app?v2', { path: 'team/app?v2', segments: ['team', 'app?v2'] }],
    ['file:///srv/git/app#x.git', { path: 'srv/git/app#x.git', segments: ['srv', 'git', 'app#x'] }],
    [
      'http://git.example.com/team/app.git?x#y',
      { path: 'team/app.git', segments: ['team', 'app'] },
    ],
    ['git@git.example.com:team/app#staging.git', { segments: ['team', 'app#staging'] }],
    [
      'https://github.com/acme/%61pp.git#x',
      { path: 'acme/%61pp.git', segments: ['acme', '%61pp'] },
    ],
    ['https://localhost:8443/app', { host: 'localhost', port: 8443, segments: ['app'] }],
    ['file:///srv/git/app.git', { form: 'file', host: '', segments: ['srv', 'git', 'app'] }],
  ])('reads %s', (remote, expected) => {
    const parsed = parseGitRemote(remote);
    if (!parsed.ok) throw new Error(`${remote} was not recognized`);
    expect(parsed.remote).toMatchObject(expected);
    expect(JSON.stringify(parsed.remote)).not.toContain('secret');
    expect(JSON.stringify(parsed.remote)).not.toContain('token');
  });

  test.each([
    '/srv/git/app.git',
    './app',
    '~/app',
    'https:///acme/app',
    'C:/repos/app',
    'C:\\repos\\app',
    'app',
    '',
  ])('does not guess at %s', remote => {
    expect(parseGitRemote(remote)).toEqual({ ok: false });
  });
});

// Every remote spelling Git's own URL documentation accepts, with what a forge
// reads from it: host, owner/repo and whether it goes over SSH. `null` marks a
// spelling that names no forge remote.
describe('every remote spelling Git accepts', () => {
  test.each<[string, { host: string; repo: string; ssh: boolean } | null]>([
    ['ssh://git@github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['ssh://github.com:22/acme/app', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['git+ssh://git@github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['ssh+git://git@github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['git://github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: false }],
    ['http://github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: false }],
    ['https://github.com/acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: false }],
    [
      'ftp://git.example.com/acme/app.git',
      { host: 'git.example.com', repo: 'acme/app', ssh: false },
    ],
    [
      'ftps://git.example.com/acme/app.git',
      { host: 'git.example.com', repo: 'acme/app', ssh: false },
    ],
    ['git@github.com:acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['deploy@github.com:acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['github.com:acme/app.git', { host: 'github.com', repo: 'acme/app', ssh: true }],
    ['file:///srv/git/acme/app.git', { host: '', repo: 'acme/app', ssh: false }],
    ['/srv/git/acme/app.git', null],
    ['../acme/app.git', null],
    ['acme/app.git', null],
  ])('%s', (remote, expected) => {
    const parsed = parseGitRemote(remote);
    expect(
      parsed.ok
        ? {
            host: parsed.remote.host,
            repo: parsed.remote.segments.slice(-2).join('/'),
            ssh: parsed.remote.form === 'ssh' || parsed.remote.form === 'scp',
          }
        : null
    ).toEqual(expected);
  });
});
