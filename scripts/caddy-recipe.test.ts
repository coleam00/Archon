import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { trackTempRoots } from '@archon/paths/test-utils';
import { MCP_LOGIN_FREE_PATHS } from '../packages/server/src/auth/mcp-login-free-paths';

const trackTempRoot = trackTempRoots();

const caddyBinary = Bun.which('caddy');
const dockerBinary = Bun.which('docker');
const composeAvailable =
  dockerBinary !== null &&
  Bun.spawnSync([dockerBinary, 'compose', 'version'], { stdout: 'pipe', stderr: 'pipe' })
    .exitCode === 0;

if (process.env.CI && process.platform === 'linux') {
  test('Linux CI supplies real Caddy and Compose for the authentication recipe', () => {
    expect(caddyBinary).not.toBeNull();
    expect(composeAvailable).toBe(true);
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objects(value: unknown): Record<string, unknown>[] {
  if (typeof value !== 'object' || value === null) return [];
  if (Array.isArray(value)) return value.flatMap(objects);
  return isObject(value) ? [value, ...Object.values(value).flatMap(objects)] : [];
}

function run(command: string[], env?: Record<string, string | undefined>): string {
  const result = Bun.spawnSync(command, { env, stdout: 'pipe', stderr: 'pipe' });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

test.skipIf(!caddyBinary || !composeAvailable)(
  'every documented Basic Auth assignment survives Compose and adapts with real Caddy',
  async () => {
    if (!caddyBinary || !dockerBinary) throw new Error('Caddy and Compose are required');
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'caddy-recipe-')));
    const config = new URL('../Caddyfile.example', import.meta.url);
    const composePath = join(root, 'compose.yml');
    const envPath = join(root, 'compose.env');
    await writeFile(
      composePath,
      'services:\n  proxy:\n    image: caddy\n    environment:\n      CADDY_BASIC_AUTH: ${CADDY_BASIC_AUTH}\n'
    );
    const hash = '$2a$14$mzq/97z9hFwkXsEuQxIIOu3RmdJT3TNBaBJzPlENPBnB2IqlvXycm';
    const sources = [
      config,
      new URL('../.env.example', import.meta.url),
      new URL('../deploy/.env.example', import.meta.url),
      new URL('../deploy/cloud-init.yml', import.meta.url),
      new URL('../packages/docs-web/src/content/docs/deployment/docker.md', import.meta.url),
    ];
    const env = { ...process.env, CADDY_BASIC_AUTH: '', DOMAIN: 'localhost', PORT: '3000' };
    const binary = caddyBinary;
    function adapt(auth: string): unknown {
      return JSON.parse(
        run([binary, 'adapt', '--config', fileURLToPath(config), '--adapter', 'caddyfile'], {
          ...env,
          CADDY_BASIC_AUTH: auth,
        })
      );
    }
    expect(objects(adapt('')).filter(value => value.handler === 'authentication')).toEqual([]);
    for (const source of sources) {
      const text = readFileSync(source, 'utf8').replaceAll('\r\n', '\n');
      const assignments = [...text.matchAll(/^([\t ]*(?:# )?)CADDY_BASIC_AUTH=([^\n]*)\n/gm)];
      expect(assignments.length, source.pathname).toBeGreaterThan(0);
      for (const match of assignments) {
        const prefix = match[1];
        const lines = text.slice(match.index).split('\n');
        const end = lines.findIndex(
          (line, index) => index > 0 && line.slice(prefix.length).trim() === "}'"
        );
        expect(end, source.pathname).toBeGreaterThan(0);
        const assignment = lines
          .slice(0, end + 1)
          .map(line => {
            expect(line.startsWith(prefix)).toBe(true);
            return line.slice(prefix.length);
          })
          .join('\n')
          .replaceAll('REPLACE_WITH_COMPLETE_HASH_OUTPUT', hash);
        expect(assignment).toStartWith("CADDY_BASIC_AUTH='");
        const auth = parseEnv(assignment).CADDY_BASIC_AUTH;
        if (auth === undefined) throw new Error(`Missing CADDY_BASIC_AUTH in ${source.pathname}`);
        expect(auth.split('\n')[1].trim()).toBe(`admin ${hash}`);
        await writeFile(envPath, assignment);
        const interpolation = run(
          [
            dockerBinary,
            'compose',
            '--env-file',
            envPath,
            '-f',
            composePath,
            'config',
            '--environment',
          ],
          { ...process.env, CADDY_BASIC_AUTH: undefined }
        );
        expect(interpolation.includes(`CADDY_BASIC_AUTH=${auth}\n`), source.pathname).toBe(true);
        const adapted = objects(adapt(auth));
        const authentication = adapted.filter(value => value.handler === 'authentication');
        expect(authentication).toHaveLength(1);
        expect(authentication[0]).toMatchObject({
          providers: { http_basic: { accounts: [{ username: 'admin', password: hash }] } },
        });
        // /mcp and the OAuth paths a hosted client signs in through reach Archon, which answers
        // with its own Bearer challenge and discovery documents, past either login.
        expect(adapted).toContainEqual(
          expect.objectContaining({
            match: [{ not: [{ path: ['/webhooks/*', '/api/health', ...MCP_LOGIN_FREE_PATHS] }] }],
            handle: authentication,
          })
        );
        const mcp = adapted.find(
          value =>
            JSON.stringify(value.match) === JSON.stringify([{ path: [...MCP_LOGIN_FREE_PATHS] }])
        );
        expect(mcp, source.pathname).toBeDefined();
        const mcpHandlers = objects(mcp?.handle);
        expect(mcpHandlers.some(value => value.handler === 'reverse_proxy')).toBe(true);
        expect(mcpHandlers.some(value => value.handler === 'authentication')).toBe(false);
      }
    }
  },
  30000
);

test.skipIf(!composeAvailable)(
  'Compose derives the app public URL from DOMAIN, and an explicit value wins',
  async () => {
    if (!dockerBinary) throw new Error('Compose is required');
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'compose-public-url-')));
    const composePath = join(root, 'docker-compose.yml');
    await copyFile(fileURLToPath(new URL('../docker-compose.yml', import.meta.url)), composePath);
    async function publicUrl(dotenv: string): Promise<unknown> {
      await writeFile(join(root, '.env'), dotenv);
      const config: unknown = JSON.parse(
        run([dockerBinary as string, 'compose', '-f', composePath, 'config', '--format', 'json'], {
          ...process.env,
          DOMAIN: undefined,
          ARCHON_PUBLIC_URL: undefined,
        })
      );
      const services = isObject(config) ? config.services : undefined;
      const app = isObject(services) ? services.app : undefined;
      if (!isObject(app) || !isObject(app.environment)) throw new Error('No app environment');
      return app.environment.ARCHON_PUBLIC_URL;
    }
    expect(await publicUrl('DOMAIN=archon.example.com\n')).toBe('https://archon.example.com');
    // A compose install without the cloud profile's DOMAIN gets no https URL it cannot serve.
    expect(await publicUrl('PORT=3000\n')).toBeOneOf(['', null, undefined]);
    expect(
      await publicUrl(
        'DOMAIN=archon.example.com\nARCHON_PUBLIC_URL=https://example.com/tools/archon\n'
      )
    ).toBe('https://example.com/tools/archon');
  },
  30000
);

// The form login's containers can outlive an update, and the new Caddyfile.example has no login.
test.skipIf(!composeAvailable)(
  'Compose refuses an .env that still sets up the removed form login',
  async () => {
    if (!dockerBinary) throw new Error('Compose is required');
    const root = trackTempRoot(await mkdtemp(join(tmpdir(), 'form-login-')));
    const compose = join(root, 'docker-compose.yml');
    await copyFile(new URL('../docker-compose.yml', import.meta.url), compose);
    const config = async (env: string): Promise<{ exitCode: number | null; stderr: string }> => {
      await writeFile(join(root, '.env'), env);
      const result = Bun.spawnSync(
        [dockerBinary, 'compose', '-f', compose, '--profile', 'cloud', 'config', '--quiet'],
        { env: { ...process.env, AUTH_PASSWORD_HASH: undefined }, stdout: 'pipe', stderr: 'pipe' }
      );
      return { exitCode: result.exitCode, stderr: result.stderr.toString() };
    };
    expect(await config('DOMAIN=archon.example.com\n')).toMatchObject({ exitCode: 0 });
    const refused = await config("AUTH_PASSWORD_HASH='$2b$12$abc'\n");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain('AUTH_PASSWORD_HASH was removed');
  }
);

test("Caddyfile.example and the public-address guide let through exactly the server's login-free MCP paths", () => {
  const caddyfile = readFileSync(new URL('../Caddyfile.example', import.meta.url), 'utf8');
  const pathsAfter = (matcher: string): string[] => {
    const line = caddyfile.split('\n').find(l => l.trim().startsWith(matcher));
    return line === undefined ? [] : line.trim().slice(matcher.length).trim().split(/\s+/);
  };
  const guide = readFileSync(
    new URL('../packages/docs-web/src/content/docs/deployment/public-url.md', import.meta.url),
    'utf8'
  );
  const row = guide.split('\n').find(l => l.startsWith('| `/mcp`'));
  const cell = row?.split('|')[1] ?? '';
  // One comparison, so a path added in the server alone names every copy that lacks it.
  expect({
    'Caddyfile.example @mcp': pathsAfter('@mcp path'),
    'Caddyfile.example @protected': pathsAfter('@protected not path'),
    'deployment/public-url.md': [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]),
  }).toEqual({
    'Caddyfile.example @mcp': [...MCP_LOGIN_FREE_PATHS],
    'Caddyfile.example @protected': ['/webhooks/*', '/api/health', ...MCP_LOGIN_FREE_PATHS],
    'deployment/public-url.md': [...MCP_LOGIN_FREE_PATHS],
  });
});
