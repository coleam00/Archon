import { describe, expect, test } from 'bun:test';
import {
  maskRemoteCredentials,
  maskRemoteCredentialsInText,
  mayHoldRemoteCredential,
  parseGitRemote,
  withRepository,
  type GitRemote,
  type RemoteLocation,
} from './git-remote';

describe('parseGitRemote', () => {
  test.each<[string, Partial<GitRemote>]>([
    [
      'https://github.com/acme/app.git',
      { form: 'https', host: 'github.com', endpoint: 'github.com', segments: ['acme', 'app'] },
    ],
    [
      'http://Git.Example.com:8080/acme/app/',
      { form: 'http', host: 'git.example.com', endpoint: 'git.example.com:8080' },
    ],
    [
      'https://github.com:443/acme/app',
      { endpoint: 'github.com', port: 443, authority: 'github.com:443' },
    ],
    [
      'ssh://git@Git.Example.com:02222/app.git',
      { endpoint: 'git.example.com:2222', port: 2222, authority: 'Git.Example.com:02222' },
    ],
    [
      'git@github.com:acme/app.git',
      { form: 'scp', sshUser: 'git', host: 'github.com', path: 'acme/app.git' },
    ],
    [
      'deploy@github.com:acme/app.git',
      { form: 'scp', sshUser: 'deploy', segments: ['acme', 'app'] },
    ],
    ['gh-work:acme/app', { form: 'scp', sshUser: undefined, host: 'gh-work', port: undefined }],
    [
      'ssh://deploy:secret@git.example.com:2222/group/sub/app.git',
      {
        form: 'ssh',
        sshUser: 'deploy',
        endpoint: 'git.example.com:2222',
        authority: 'git.example.com:2222',
        segments: ['group', 'sub', 'app'],
      },
    ],
    ['git://git.example.com/acme/app.git', { form: 'git', sshUser: undefined }],
    ['https://user:token@github.com/acme/app', { sshUser: undefined, path: 'acme/app' }],
    ['ssh://git@github.com:22/acme/app', { endpoint: 'github.com', port: 22 }],
    ['https://me@corp.example:token@github.com/acme/app', { host: 'github.com', path: 'acme/app' }],
    ['git@h:/srv/git/app.git', { host: 'h', repository: '/srv/git/app' }],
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
    ['https://localhost:8443/app', { endpoint: 'localhost:8443', segments: ['app'] }],
    ['file:///srv/git/app.git', { form: 'file', host: '', segments: ['srv', 'git', 'app'] }],
  ])('reads %s', (remote, expected) => {
    const parsed = parseGitRemote(remote);
    if (parsed.kind !== 'git') throw new Error(`${remote} was not recognized`);
    expect(parsed.remote).toMatchObject(expected);
    expect(JSON.stringify(parsed.remote)).not.toContain('secret');
    expect(JSON.stringify(parsed.remote)).not.toContain('token');
  });

  test.each<[string, Partial<RemoteLocation>]>([
    ['s3://key:secret@bucket/app?sig=token', { host: 'bucket', repository: 'app' }],
    ['svn://github.com:3690/acme/app', { endpoint: 'github.com:3690', segments: ['acme', 'app'] }],
    ['git@github.com:', { host: 'github.com', segments: [] }],
  ])('reads where %s points without calling it a Git remote', (remote, expected) => {
    const parsed = parseGitRemote(remote);
    if (parsed.kind !== 'other') throw new Error(`${remote} was read as ${parsed.kind}`);
    expect(parsed.remote).toMatchObject(expected);
    expect(JSON.stringify(parsed.remote)).not.toMatch(/secret|token/);
  });

  test.each([
    '/srv/git/app.git',
    './app',
    '~/app',
    'https:///acme/app',
    'https://github%2Ecom/acme/app',
    'C:/repos/app',
    'C:\\repos\\app',
    'app',
    '',
  ])('does not guess at %s', remote => {
    expect(parseGitRemote(remote)).toEqual({ kind: 'unrecognized' });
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
      parsed.kind === 'git'
        ? {
            host: parsed.remote.host,
            repo: parsed.remote.segments.slice(-2).join('/'),
            ssh: parsed.remote.form === 'ssh' || parsed.remote.form === 'scp',
          }
        : null
    ).toEqual(expected);
  });
});

describe('maskRemoteCredentials', () => {
  test.each([
    ['https://user:secret@git.example/acme/app', 'https://***@git.example/acme/app'],
    ['https://user:se/cr@et@git.example/acme/app', 'https://***@git.example/acme/app'],
    ['https://user:a#secret@git.example/acme/app', 'https://***'],
    ['https://git.example/acme/app?token=a@secret', 'https://git.example/acme/app?***'],
    // Documented over-mask: a port then a path `@` reads like an all-digit password with a `/`.
    ['https://github.com:443/acme/one@v2.git', 'https://***@v2.git'],
    ['ssh://secret@git.example:2222/acme/app', 'ssh://***@git.example:2222/acme/app'],
    ['user:secret@git.example:acme/app', '***@git.example:acme/app'],
    ['git@git.example:acme/app?token=secret', 'git@git.example:acme/app?***'],
    ['codecommit::eu-west-1://secret@app', 'codecommit::eu-west-1://***@app'],
  ])('masks %s', (address, expected) => {
    expect(maskRemoteCredentials(address)).toBe(expected);
  });

  test.each([
    'https://github.com/acme/app.git',
    'https://github.com/acme/one@v2.git',
    'git@github.com:acme/app.git',
    'ssh://git@github.com/acme/app',
    'gh-work:acme/app',
    '/srv/python@3/app#1',
    '../python@3/app',
    'C:\\repos\\app@2',
    'file:///srv/python@3/app',
  ])('leaves %s as written', address => {
    expect(maskRemoteCredentials(address)).toBe(address);
  });
});

describe('maskRemoteCredentialsInText', () => {
  test.each([
    ["fatal: unable to access 'https://secret@git.example/a/b/': 403"],
    ['fatal: clone failed for https://oauth2:glpat-secret@git.example/owner/repo.git'],
    ['user:secret@git.example: Permission denied (publickey,password).'],
    ['Cloning...\nsecret@git.example: Permission denied (publickey).'],
    ["error: failed to push some refs to 'git.example:a/b?secret'"],
  ])('masks the address in %s', text => {
    const masked = maskRemoteCredentialsInText(text);
    expect(masked).not.toContain('secret');
    expect(masked).toContain('git.example');
  });

  test('masks the parts of a known address wherever they appear', () => {
    const address = 'ssh://user:top%2Fsecret@git.example/a/b?query-secret';
    const text = "user 'top/secret' refused, query-secret unknown, password top%2Fsecret";
    expect(maskRemoteCredentialsInText(text, [address])).toBe(
      "user '***' refused, *** unknown, password ***"
    );
  });

  test('leaves links alone when a known address has an `@` in its path', () => {
    const text = 'https://github.com/acme/one/issues/5';
    expect(maskRemoteCredentialsInText(text, ['https://github.com/acme/one@v2.git'])).toBe(text);
    expect(maskRemoteCredentialsInText(text)).toBe(text);
  });

  test('keeps a login the known address prints in its path, but masks the login', () => {
    const address = 'https://acme@github.com/acme/repo.git';
    expect(
      maskRemoteCredentialsInText(
        `clone ${address} failed; see https://github.com/acme/repo/issues/5`,
        [address]
      )
    ).toBe(
      'clone https://***@github.com/acme/repo.git failed; see https://github.com/acme/repo/issues/5'
    );
  });

  test.each([
    [
      'https://user:se/cr@et@git.example/acme/app',
      'pw se/cr@et and user:se/cr@et',
      'pw *** and ***',
    ],
    [
      'https://ghp_x@github.com/acme/app',
      'token ghp_x rejected for https://ghp_x@github.com/acme/app',
      'token *** rejected for https://***@github.com/acme/app',
    ],
    // git ends the login at the first `@` before the first `/`, so it sends `pass` and `tok`.
    ['https://user:pass@host/one@v2.git', 'failed with pass here', 'failed with *** here'],
    ['https://tok@en@host/r.git', 'token tok rejected', 'token *** rejected'],
  ])('masks the login of known address %s everywhere', (address, text, expected) => {
    expect(maskRemoteCredentialsInText(text, [address])).toBe(expected);
  });

  test('masks a known address whose credential holds spaces and quotes', () => {
    const address = "https://user:my 'secret' word@git.example/a/b";
    expect(maskRemoteCredentialsInText(`git clone ${address} /target`, [address])).toBe(
      'git clone https://***@git.example/a/b /target'
    );
  });

  test('leaves ordinary git output as written', () => {
    const text =
      "git@github.com: Permission denied\nfatal: path 'a@b' not found\nsee https://docs.example/git#https-urls";
    expect(maskRemoteCredentialsInText(text)).toBe(text);
  });

  test('the cheap pre-check covers every character that can trigger a mask', () => {
    for (const text of [
      'https://user@git.example/a',
      'https://git.example/a?token=secret',
      'git.example:a/b#secret',
    ]) {
      expect(maskRemoteCredentialsInText(text)).not.toBe(text);
      expect(mayHoldRemoteCredential(text)).toBe(true);
    }
  });

  test('the cheap pre-check rejects text with no trigger character', () => {
    for (const text of ['https://git.example/a', 'nothing to mask here']) {
      expect(maskRemoteCredentialsInText(text)).toBe(text);
      expect(mayHoldRemoteCredential(text)).toBe(false);
    }
  });
});

describe('withRepository', () => {
  test.each([
    ['https://github.com/acme/app.git', 'https://github.com/new/name.git'],
    [
      'https://user:tok@Git.Example.com:8080/group/sub/app/',
      'https://user:tok@Git.Example.com:8080/new/name/',
    ],
    ['git@github.com:acme/app.git', 'git@github.com:new/name.git'],
    ['git@github.com:/acme/app', 'git@github.com:/new/name'],
    ['ssh://deploy@git.example.com:2222/acme/app', 'ssh://deploy@git.example.com:2222/new/name'],
    [' gh-work:acme/app ', 'gh-work:new/name'],
  ])('replaces only the path of %s', (url, expected) => {
    expect(withRepository(url, 'new/name')).toBe(expected);
  });

  test.each([
    'file:///srv/acme/app',
    '/srv/acme/app',
    'C:/acme/app',
    's3://bucket/app',
    'https://github.com/acme/app?app',
    'https://github.com/acme/app#acme/app',
  ])('refuses %s, whose path is not a repository on a host', url => {
    expect(withRepository(url, 'new/name')).toBeNull();
  });
});
