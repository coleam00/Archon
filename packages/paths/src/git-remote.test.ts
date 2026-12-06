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
    'ftp://host/acme/app',
    'app',
    '',
  ])('does not guess at %s', remote => {
    expect(parseGitRemote(remote)).toEqual({ ok: false });
  });
});
