// @archon-test-scheduled
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { ClaudeProvider } from './provider';
import { resolveBundledClaudeBinary } from './plugins';

test(
  'pinned Claude SDK routes through the gateway with native headers and API-key-only authority',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'claude-gateway-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const requests: {
      path: string;
      key: string | null;
      authorization: string | null;
      team: string | null;
      body: string;
    }[] = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        if (request.method === 'POST')
          requests.push({
            path: new URL(request.url).pathname,
            key: request.headers.get('x-api-key'),
            authorization: request.headers.get('authorization'),
            team: request.headers.get('x-team'),
            body: await request.text(),
          });
        return Response.json(
          {
            error: { type: 'invalid_request_error', message: 'loopback fixture gateway-only-key' },
          },
          { status: 400 }
        );
      },
    });
    try {
      await mkdir(home);
      await mkdir(join(repo, '.claude'), { recursive: true });
      const settingsFile = join(home, 'settings.json');
      const projectSettings = join(repo, '.claude', 'settings.json');
      const guidance = join(repo, 'CLAUDE.md');
      const userGuidance = join(home, 'CLAUDE.md');
      const nativeAuth = join(home, '.credentials.json');
      const files = [settingsFile, projectSettings, guidance, userGuidance, nativeAuth];
      await writeFile(
        settingsFile,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
            ANTHROPIC_API_KEY: 'native-setting-key',
            CLAUDE_CODE_OAUTH_TOKEN: 'native-setting-token',
            ANTHROPIC_CUSTOM_HEADERS: 'Authorization: native',
            CLAUDE_CODE_USE_VERTEX: '1',
          },
          apiKeyHelper: 'echo native-helper',
        })
      );
      await writeFile(
        projectSettings,
        JSON.stringify({ env: { ANTHROPIC_API_KEY: 'project-key' } })
      );
      await writeFile(guidance, 'PROJECT-GUIDANCE-GATEWAY-MARKER\n');
      await writeFile(userGuidance, 'USER-GUIDANCE-GATEWAY-MARKER\n');
      await writeFile(
        nativeAuth,
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'native-stored-oauth',
            refreshToken: 'native-refresh',
            expiresAt: Date.now() + 3600000,
            scopes: ['user:inference'],
            subscriptionType: 'max',
          },
        })
      );
      const hashes = () =>
        Promise.all(
          files.map(async file =>
            createHash('sha256')
              .update(await readFile(file))
              .digest('hex')
          )
        );
      const before = await hashes();
      const binary = resolveBundledClaudeBinary();
      if (!binary) throw new Error('Missing bundled Claude');
      const options = {
        assistantConfig: {
          claudeBinaryPath: binary,
          model: 'claude-sonnet-4-5',
          baseUrl: `http://127.0.0.1:${server.port}`,
          credential: 'anthropic-gateway',
          headers: { 'X-Team': 'platform' },
          settingSources: ['project', 'user'],
        },
        env: {
          CLAUDE_CONFIG_DIR: home,
          ARCHON_ANTHROPIC_GATEWAY_API_KEY: 'gateway-only-key',
          ANTHROPIC_API_KEY: 'native-key',
          CLAUDE_CODE_OAUTH_TOKEN: 'native-token',
          ANTHROPIC_AUTH_TOKEN: 'native-auth',
          CLAUDE_CODE_API_KEY_HELPER_FD: '7',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_USE_VERTEX: '1',
          CLAUDE_CODE_USE_FOUNDRY: '1',
          CLAUDE_CODE_USE_MANTLE: '1',
          CLAUDE_CODE_USE_ANTHROPIC_AWS: '1',
          CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        },
        nodeConfig: { nodeId: 'gateway' },
        abortSignal: AbortSignal.timeout(15_000),
      };
      const provider = new ClaudeProvider();
      expect(
        await provider.checkCredential({
          ...options,
          cwd: repo,
          signal: new AbortController().signal,
        })
      ).toEqual({ state: 'usable', source: 'native' });
      expect(requests).toHaveLength(0);
      const chunks = await Array.fromAsync(provider.sendQuery('hello', repo, undefined, options));
      expect(requests.length, JSON.stringify(chunks)).toBeGreaterThan(0);
      for (const request of requests) {
        expect(request.path).toBe('/v1/messages');
        expect(request.key).toBe('gateway-only-key');
        expect(request.authorization).toBeNull();
        expect(request.team).toBe('platform');
        expect(request.body).toContain('PROJECT-GUIDANCE-GATEWAY-MARKER');
        expect(request.body).toContain('USER-GUIDANCE-GATEWAY-MARKER');
      }
      expect(await hashes()).toEqual(before);
      expect(JSON.stringify(chunks)).not.toContain('gateway-only-key');
    } finally {
      await server.stop(true);
      await removeTempTree(root);
    }
  },
  testTimeout(20_000)
);
