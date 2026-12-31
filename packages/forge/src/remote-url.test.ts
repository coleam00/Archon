import { describe, expect, test } from 'bun:test';
import { httpsDefaultPortRemoteHost, remoteHost } from './remote-url';

describe('remoteHost', () => {
  test.each([
    ['git+ssh://git@github.com/acme/app.git', 'github.com'],
    ['ssh+git://git@github.com/acme/app.git', 'github.com'],
    [' git@github.com:acme/app.git', 'github.com'],
    ['git@[::1]:acme/app', '[::1]'],
    ['ssh://git@[::1]:22/acme/app', '[::1]:22'],
    ['https://GitHub.com/acme/app.git', 'github.com'],
    ['https://user:token@github.com/acme/app.git', 'github.com'],
    ['https://github.com:443/acme/app', 'github.com:443'],
    ['https://github.com:0443/acme/app', 'github.com:443'],
    ['http://git.example.com:8080/acme/app', 'git.example.com:8080'],
    ['ssh://git@github.com/acme/app', 'github.com'],
    ['ssh://git@github.com:22/acme/app', 'github.com:22'],
    ['ssh://git@SSH.GitHub.com:443/acme/app', 'ssh.github.com:443'],
    ['git://git.example.com/acme/app', 'git.example.com'],
    ['git@GitHub.com:acme/app.git', 'github.com'],
    ['gh-work:acme/app', 'gh-work'],
  ])('reads %s', (remote, host) => {
    expect(remoteHost(remote)).toBe(host);
  });

  test.each([
    null,
    '',
    '/srv/acme/app',
    './acme:app',
    '~/acme:app',
    'C:/acme/app',
    'C:\\acme\\app',
    'file:///srv/acme/app',
    'file://github.com/acme/app',
    'ftp://github.com/acme/app',
    'ftps://github.com/acme/app',
    's3://bucket/app',
    'https://github。com/acme/app',
    'user@x@github.com:acme/app',
  ])('names no forge for %s', remote => {
    expect(remoteHost(remote)).toBeUndefined();
  });
});

test.each([
  ['https://github.com:443/acme/app', 'github.com'],
  ['https://github.com:0443/acme/app', 'github.com'],
  ['https://github.com/acme/app', undefined],
  ['https://github.com:8443/acme/app', undefined],
  ['http://github.com:443/acme/app', undefined],
  ['ssh://git@github.com:443/acme/app', undefined],
])('the HTTPS default-port host of %s is %s', (remote, host) => {
  expect(httpsDefaultPortRemoteHost(remote)).toBe(host);
});
