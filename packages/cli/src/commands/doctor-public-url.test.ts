import { describe, expect, mock, test } from 'bun:test';
import { checkPublicUrl, type ProbeFetch } from './doctor-public-url';

const PUBLIC = { ARCHON_PUBLIC_URL: 'https://archon.example.test/tools/archon/' };

function answering(response: Response | Error): ReturnType<typeof mock<ProbeFetch>> {
  return mock<ProbeFetch>(async () => {
    if (response instanceof Error) throw response;
    return response;
  });
}

describe('checkPublicUrl', () => {
  test('unset is skipped and names what needs it', async () => {
    const fetchFn = answering(new Error('not called'));
    const result = await checkPublicUrl({}, fetchFn);
    expect(result).toMatchObject({ label: 'Public URL', status: 'skip' });
    expect(result.message).toContain('ARCHON_PUBLIC_URL not set');
    expect(result).toMatchObject({
      fixes: ['Set ARCHON_PUBLIC_URL: https://archon.diy/deployment/public-url/'],
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test('http off loopback fails with the reason', async () => {
    const result = await checkPublicUrl(
      { ARCHON_PUBLIC_URL: 'http://192.168.1.10:3090' },
      answering(new Error('not called'))
    );
    expect(result.status).toBe('fail');
    expect(result.message).toContain('must be an https URL');
    expect(result).toMatchObject({
      fixes: ['Set ARCHON_PUBLIC_URL: https://archon.diy/deployment/public-url/'],
    });
  });

  test('a loopback URL warns that only this machine can reach it', async () => {
    const fetchFn = answering(new Error('not called'));
    const result = await checkPublicUrl({ ARCHON_PUBLIC_URL: 'http://localhost:3090' }, fetchFn);
    expect(result.status).toBe('warn');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("Archon's 401 Bearer challenge at <base>/mcp passes, without following redirects", async () => {
    const fetchFn = answering(
      new Response('{}', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
    );
    const result = await checkPublicUrl(PUBLIC, fetchFn);
    expect(result.status).toBe('pass');
    const [target, init] = fetchFn.mock.calls[0] ?? [];
    expect(target).toBe('https://archon.example.test/tools/archon/mcp');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });

  test.each([
    ['a login redirect', new Response(null, { status: 302, headers: { Location: '/login' } })],
    ['a page that answers 200', new Response('<html>', { status: 200 })],
    [
      'a 401 with another scheme',
      new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="x"' } }),
    ],
  ])('%s fails and names the status', async (_case, response) => {
    const result = await checkPublicUrl(PUBLIC, answering(response));
    expect(result.status).toBe('fail');
    expect(result.message).toContain(`answered ${response.status}`);
    expect(result).toMatchObject({
      fixes: ['check the host, and that no login proxy sits in front of /mcp'],
    });
  });

  test('no answer warns and asks whether serve and the tunnel are up', async () => {
    const result = await checkPublicUrl(PUBLIC, answering(new Error('connection refused')));
    expect(result.status).toBe('warn');
    expect(result.message).toContain('connection refused');
    expect(result).toMatchObject({
      fixes: ['Check that `archon serve` is running and that the proxy or tunnel is up'],
    });
  });
});
