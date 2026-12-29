import { afterEach, describe, expect, it } from 'bun:test';
import {
  collectCredentialValues,
  redactAuthoredText,
  redactCredentialText,
  redactCredentialValues,
  redactKnownSecrets,
  redactLogLine,
  redactPublicText,
  registerSecret,
} from './credential-redaction';

const ENV_KEYS = [
  'GH_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'GITEA_TOKEN',
  'SHORT_TOKEN',
  'SORT_KEY',
  'DB_PASSWORD',
  'SCHEME_TOKEN',
  'INPUTS_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('collectCredentialValues', () => {
  it('skips a workflow input named like a credential unless its key is protected', () => {
    const env = {
      INPUTS_KEY: 'PROJ-12',
      INPUTS_API_TOKEN: 'protected-value-1',
      GH_TOKEN: 'ghp_realtoken123',
    };
    expect(collectCredentialValues(env, ['INPUTS_API_TOKEN'])).toEqual([
      'protected-value-1',
      'ghp_realtoken123',
    ]);
  });

  it('knows a credential by its variable name, and leaves a path to one readable', () => {
    const env = {
      ARCHON_TURN_CREDENTIAL: 'archon_turn_value',
      AWS_BEARER_TOKEN_BEDROCK: 'bedrock-key',
      GOOGLE_APPLICATION_CREDENTIALS: '/srv/adc.json',
    };
    expect(collectCredentialValues(env)).toEqual(['archon_turn_value', 'bedrock-key']);
  });
});

describe('ANTHROPIC_CUSTOM_HEADERS', () => {
  const headers =
    'x-gateway-key: sk-gateway-0001\r\nAuthorization: Bearer gw-bearer-0002\nX-Env: dev';

  it('masks each header value on its own, however the text quotes it', () => {
    process.env.ANTHROPIC_CUSTOM_HEADERS = headers;
    const text = 'dev gateway refused sk-gateway-0001 and gw-bearer-0002';
    const masked = 'dev gateway refused [REDACTED] and [REDACTED]';
    expect(redactCredentialValues(text)).toBe(masked);
    expect(redactLogLine(JSON.stringify({ text }))).toBe(JSON.stringify({ text: masked }));
  });

  it("is read from a request's env too", () => {
    const values = collectCredentialValues({ ANTHROPIC_CUSTOM_HEADERS: headers });
    expect(redactKnownSecrets('refused Bearer gw-bearer-0002', values)).toBe('refused [REDACTED]');
  });
});

describe('redactCredentialValues', () => {
  it('leaves the value of a workflow input in the process env readable', () => {
    process.env.INPUTS_KEY = 'a';
    expect(redactCredentialValues('Pushed main-123 to a branch')).toBe(
      'Pushed main-123 to a branch'
    );
  });

  it('masks a registered value with no per-call values, also JSON-escaped', () => {
    const token = 'registered-token-"quoted"\\path';
    registerSecret(token);
    const line = `plain ${token} json ${JSON.stringify({ token })}`;
    const masked = redactCredentialValues(line);
    expect(masked.includes(token)).toBe(false);
    expect(masked.includes(JSON.stringify(token).slice(1, -1))).toBe(false);
    expect(masked).toBe('plain [REDACTED] json {"token":"[REDACTED]"}');
  });

  it('masks a forge token from the process env, read at redaction time', () => {
    process.env.GH_TOKEN = 'env-github-token-value';
    process.env.GITLAB_TOKEN = 'glpat-abc123456';
    process.env.GITEA_TOKEN = 'gitea-secret-456';
    expect(
      redactCredentialValues('a env-github-token-value b glpat-abc123456 c gitea-secret-456')
    ).toBe('a [REDACTED] b [REDACTED] c [REDACTED]');
  });

  it('matches regex metacharacters literally', () => {
    process.env.GH_TOKEN = 'token.a+[b](c)${d}^|?\\end';
    expect(redactCredentialValues(`${process.env.GH_TOKEN} tokenXaabcccc`)).toBe(
      '[REDACTED] tokenXaabcccc'
    );
  });

  it('masks a short forge env value in text, but does not register a short value', () => {
    process.env.GITEA_TOKEN = 'gt-abc';
    registerSecret('true');
    expect(redactCredentialValues('true gt-abc')).toBe('true [REDACTED]');
  });

  it('keeps an early registered value masked after many later registrations', () => {
    const first = 'first-registered-token-0001';
    registerSecret(first);
    for (let i = 0; i < 5000; i++) registerSecret(`later-registered-token-${String(i)}`);
    expect(redactCredentialValues(`saw ${first}`)).toBe('saw [REDACTED]');
  });

  it('masks an unregistered GitHub App installation token by its prefix', () => {
    expect(redactCredentialValues(`x ghs_${'a'.repeat(36)} y`)).toBe('x [REDACTED] y');
  });

  it("masks GitHub's newer installation token whole, and leaves the sentence's dot", () => {
    const token = `ghs_123456_eyJhbGciOi.eyJpc3Mi-Oi.${'s'.repeat(43)}`;
    expect(redactCredentialValues(`refused ${token}.`)).toBe('refused [REDACTED].');
  });
});

// Built from parts, so no scanner takes this file for a leak.
const tail = 'aB3dE5gH7jK9mN1pQ2rS'.repeat(5);
const hex = '0a1b2c3d'.repeat(8);
const openRouterKey = `sk-or-v1-${hex}`;

describe('redactPublicText', () => {
  it.each([
    ['Anthropic API', `sk-ant-api03-${tail.slice(0, 93)}AA`],
    ['Claude Code login', `sk-ant-oat01-${tail.slice(0, 95)}`],
    ['OpenAI project', `sk-proj-${tail}_-${tail.slice(0, 54)}`],
    ['older OpenAI', `sk-${tail.slice(0, 48)}`],
    ['Codex ChatGPT login', `eyJ${tail.slice(0, 40)}.eyJ${tail}.${tail.slice(0, 86)}`],
    ['OpenRouter', openRouterKey],
    ['MiniMax plan', `sk-cp-${tail}`],
    ['Qwen plan', `sk-sp-${hex.slice(0, 32)}`],
    ['Kimi Code', `sk-kimi-${tail.slice(0, 64)}`],
    ['ZenMux', `sk-ai-v1-${hex}`],
    ['ZenMux subscription', `sk-ss-v1-${hex}`],
    ['Helicone', `sk-helicone-${['a1b2c3d', 'e4f5g6h', 'i7j8k9l', 'm1n2o3p'].join('-')}`],
    ['Novita', `sk_${tail.slice(0, 43)}`],
    ['Xpersona', `sk_sandbox_${hex.slice(0, 12)}_${tail.slice(0, 32)}`],
    ['Requesty', `rqsty-sk-aB3+${tail}/9Z=`],
    ['Chutes', `cpk_${hex.slice(0, 32)}.${hex.slice(0, 32)}.${tail.slice(0, 32)}`],
    ['Venice inference', `VENICE_INFERENCE_KEY_aB-3_${tail.slice(0, 37)}`],
    ['Venice admin', `VENICE_ADMIN_KEY_aB-3_${tail.slice(0, 37)}`],
    ['older Venice', `VENICE-INFERENCE-KEY-aB-3_${tail.slice(0, 37)}`],
    ['ModelScope UUID', 'ms-0a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d'],
    ['MegaNova', `ak_W4KL-0Rw8_${tail.slice(0, 32)}`],
    ['Auriko', `ak_live_${tail.slice(0, 32)}`],
    ['Meta', `LLM_1234567890123456_${tail.slice(0, 27)}`],
    ['Nvidia', `nvapi-${tail.slice(0, 11)}_-${tail.slice(0, 51)}`],
    ['Together project', `tgp_v1_${tail.slice(0, 11)}-${tail.slice(0, 31)}`],
    ['Together organization', `tgo_v1_${tail.slice(0, 11)}-${tail.slice(0, 31)}`],
    ['Baseten', `b10_${tail.slice(0, 8)}.${tail.slice(0, 32)}`],
    ['Bedrock long-term', `ABSK${tail}${tail.slice(0, 27)}=`],
    ['Bedrock short-term', `bedrock-api-key-${tail}/+${tail}==`],
    ['Databricks', `dapi${hex.slice(0, 32)}-2`],
    ['DigitalOcean', `dop_v1_${hex}`],
    ['Weights & Biases', `wandb_v1_${tail.slice(0, 27)}_${tail.slice(0, 49)}`],
    ['GitHub personal', `ghp_${tail.slice(0, 36)}`],
    ['GitHub fine-grained', `github_pat_${tail.slice(0, 22)}_${tail.slice(0, 59)}`],
    ['GitHub installation', `ghs_123456_eyJ${tail}.eyJ${tail}.${tail.slice(0, 86)}`],
    ['GitLab personal', `glpat-${tail.slice(0, 20)}`],
    ['newer GitLab personal', `glpat-${tail.slice(0, 27)}.01.${hex.slice(0, 9)}`],
    ['Slack bot', `xoxb-123456789012-1234567890123-${tail.slice(0, 24)}`],
    ['Slack app-level', `xapp-1-A0123456789-1234567890123-${tail.slice(0, 64)}`],
    ['Google API', `AIza${tail.slice(0, 35)}`],
    ['newer Google API', `AQ.Ab${tail.slice(0, 48)}`],
    ['AWS access', `AKIA${'ABCD2345'.repeat(2)}`],
    ['private', `-----BEGIN PRIVATE KEY-----\n${tail.slice(0, 64)}\n-----END PRIVATE KEY-----`],
  ])('masks a full %s key Archon does not know, whole', (_kind, key) => {
    expect(redactPublicText(`refused "${key}" at ${key}.`)).toBe(
      'refused "[REDACTED]" at [REDACTED].'
    );
  });

  // Vendors Pi and OpenCode can be set up with, and the prefixes they publish.
  it.each([
    ['Aigrow', 'ag_ mk_'],
    ['AI Stupid Level', 'aism_'],
    ['Aixy', 'aat_ gak_'],
    ['AKI.IO', 'aki-'],
    ['AnonRouter', 'ar_ arm_'],
    ['Adaption', 'pt_live_'],
    ['Arcee', 'rcai-'],
    ['Augure', 'aug_cli_ aug_mcp_live_'],
    ['Blueclaw', 'bc_'],
    ['Cerebras', 'csk-'],
    ['Cloudflare', 'cfat_ cfk_ cfut_'],
    ['Coral Bricks', 'cb_'],
    ['CrossModel', 'cm-'],
    ['Dothoosh', 'dh_live_ dh_test_'],
    ['Echo', 'sb_live_'],
    ['Eden AI management', 'mgmt-eden-'],
    ['Ezkielyna', 'flash-plan- luna-plan-'],
    ['Fireworks', 'fw_ fpk_'],
    ['Friendli', 'flp_'],
    ['Frogbot', 'fb_ fb_api_'],
    ['GraphN', 'gn_'],
    ['The Grid', 'grid_at_ grid_rt_'],
    ['Groq', 'gsk_'],
    ['Hugging Face', 'hf_ api_org_'],
    ['Impossibl', 'imp-rt-'],
    ['InferAll', 'ifu_'],
    ['Inference.net SCIM', 'inf_scim_'],
    ['InferenceAPIs', 'ia-'],
    ['JoinGonka', 'jg- gm- gw_'],
    ['Kenari', 'kn- kapp_at_ kapp_rt_'],
    ['Klavo', 'kl-'],
    ['LLM Gateway', 'llmgtwy_ llmgmk_'],
    ['LLMTR', 'llmtr-'],
    ['Lyceum', 'lk_'],
    ['MegaNova', 'msk_live_ nk_'],
    ['MeraGPT', 'mg-live-'],
    ['Merge Gateway', 'mg_'],
    ['Modal', 'ws-'],
    ['ModelScope', 'ms-'],
    ['Moonshot environment', 'ewk-'],
    ['Munito', 'munitoai_'],
    ['NEAR AI', 'rt_'],
    ['Neon', 'napi_ nsk_live_ nt_live_'],
    ['NodeCode', 'nco_'],
    ['OpenReason', 'or_ingest_'],
    ['Opper', 'op- op-mak-'],
    ['Paralon', 'prlc_'],
    ['Perplexity', 'pplx-'],
    ['Phala', 'phak_'],
    ['Phase', 'phk_'],
    ['Rayline', 'rlk-'],
    ['Refuseless', 'abl_'],
    ['Runcrate', 'rc_live_'],
    ['Salad', 'salad_cloud_user_'],
    ['Sokkan', 'skr_'],
    ['Superbot', 'sbc_ sbk_'],
    ['TensorX', 'tn_'],
    ['Tinfoil', 'tk_ tf_ admin_'],
    ['ToAPIs', 'uat_'],
    ['Tokenify', 'tk-live- tk-test-'],
    ['TokenLab', 'mt-'],
    ['Upstage', 'up_'],
    ['Vercel', 'vca_ vci_ vck_ vcp_ vcr_'],
    ['xAI', 'xai-'],
    ['Xiaomi plan', 'tp- ttp-'],
    ['Zenifra', 'znf_'],
    ['ZeroGPU', 'zgpu-api- zgpu-sdk- zgsk_'],
  ])('masks a key after each prefix of %s, and no name', (_vendor, prefixes) => {
    for (const prefix of prefixes.split(' ')) {
      expect(redactPublicText(`refused ${prefix}${tail.slice(0, 32)}_${hex}.`)).toBe(
        'refused [REDACTED].'
      );
      const name = `${prefix}rule-table_for_the-gateway_hosts2`;
      expect(redactPublicText(name)).toBe(name);
    }
  });

  const pem = (body: string): string => `-----BEGIN RSA PRIVATE KEY-----${body}`;
  const line = 'MIIEowIBAAKCAQEA'.repeat(4);

  it.each([
    ['escaped newlines', pem(`\\n${line}\\n${line}\\nabc=\\n-----END RSA PRIVATE KEY-----`)],
    [
      'encryption headers',
      pem(`\nProc-Type: 4,ENCRYPTED\n\n${line}\n-----END RSA PRIVATE KEY-----`),
    ],
    ['its end cut off', pem(`\n${line}\n${line}\nMIIEow`)],
  ])('masks a private key block with %s', (_case, block) => {
    expect(redactPublicText(`bad key ${block}… Try again`)).toBe('bad key [REDACTED]… Try again');
  });

  it('masks a key after an escaped newline or a colour code', () => {
    const key = `sk-ant-oat01-${'a1B2'.repeat(20)}`;
    expect(redactPublicText(`one\\n${key} \u001b[31m${key}`)).toBe(
      'one\\n[REDACTED] \u001b[31m[REDACTED]'
    );
  });

  it.each([
    'max output tokens exceeded for design-tokens; the password field is a secret',
    `commit cc710335c270a50335b072e46e1bebc85b9cb7b7 on task-cc710335c270a50335b072e46e1bebc85b9cb7b7`,
    'Incorrect API key provided: sk-proj-****WXYZ.',
    'Set OPENROUTER_API_KEY=sk-or-v1-... and call hf_tokenizer_config_loader_for_tests()',
    'See http-connectionpoolsettingsreference and sk-learn-pipelines-and-transformers-guide',
    'Kernel: sk_reuseport_select_socket_ops4 on task-1234567890abcdef1234',
    'export ANTHROPIC_API_KEY=sk-ant-api03-your-key-here',
    'A PEM file starts with -----BEGIN PRIVATE KEY----- and then holds base64 text.',
  ])('leaves ordinary text as written: %s', text => {
    expect(redactPublicText(text)).toBe(text);
  });
});

describe('redactAuthoredText', () => {
  it('masks a registered secret and a published key, and no env value', () => {
    process.env.SORT_KEY = 'main';
    registerSecret('registered-for-authored-text');
    expect(
      redactAuthoredText(`merge main into dev: registered-for-authored-text, ${openRouterKey}`)
    ).toBe('merge main into dev: [REDACTED], [REDACTED]');
  });
});

describe('redactKnownSecrets', () => {
  it('leaves a secret-named env value of this process as is', () => {
    process.env.SHORT_TOKEN = 'abc';
    expect(redactKnownSecrets('{"head":"abc-feature"}')).toBe('{"head":"abc-feature"}');
  });

  it('masks passed and registered values, also JSON-escaped, and installation tokens', () => {
    const passed = 'passed-"token"-value';
    const registered = 'registered-for-parsed-reply';
    registerSecret(registered);
    const reply = JSON.stringify({ passed, registered, app: `ghs_${'b'.repeat(36)}` });
    expect(redactKnownSecrets(reply, [passed])).toBe(
      '{"passed":"[REDACTED]","registered":"[REDACTED]","app":"[REDACTED]"}'
    );
  });
});

describe('redactCredentialText', () => {
  it('masks a secret-named env value, an installation token and a URL login', () => {
    process.env.GH_ENTERPRISE_TOKEN = 'entsecret123';
    expect(
      redactCredentialText(
        'failed with entsecret123 and ghs_ABCDEF at https://tok123@github.com/o/r.git'
      )
    ).toBe('failed with [REDACTED] and [REDACTED] at https://***@github.com/o/r.git');
  });

  it('leaves a remote without credentials and plain text as written', () => {
    for (const text of ['https://github.com/o/r.git', 'nothing secret here']) {
      expect(redactCredentialText(text)).toBe(text);
    }
  });

  it('masks a password holding a `#`', () => {
    const masked = redactCredentialText('clone https://user:a#secret@git.example/acme/app failed');
    expect(masked).toBe('clone https://*** failed');
  });

  it('masks the values a caller passes, after the URLs', () => {
    expect(
      redactCredentialText('clone https://clone-user:clone-pass@git.example/a as clone-user', {
        values: ['clone-user', 'clone-pass'],
      })
    ).toBe('clone https://***@git.example/a as [REDACTED]');
  });

  it('reads the URL before a secret equal to its scheme is replaced', () => {
    process.env.SHORT_TOKEN = 'https';
    const masked = redactCredentialText('clone https://user:p/wsecret@git.example/acme/app');
    expect(masked).toBe('clone [REDACTED]://***@git.example/acme/app');
  });
});

describe('redactLogLine', () => {
  it('keeps the line valid JSON when a secret matches a number or an escape', () => {
    process.env.DB_PASSWORD = '12345678';
    process.env.SHORT_TOKEN = 'abc';
    const line = `${JSON.stringify({
      time: 912345678000,
      port: 12345678,
      msg: 'pw 12345678, abc',
      tab: '\test1234',
    })}\n`;
    const masked = redactLogLine(line);
    expect(JSON.parse(masked)).toEqual({
      time: 912345678000,
      port: '[REDACTED]',
      msg: 'pw [REDACTED], abc',
      tab: '\test1234',
    });
    expect(masked.endsWith('\n')).toBe(true);
  });

  it('keeps a workflow input readable beside a masked credential', () => {
    process.env.INPUTS_KEY = 'PROJECT-1234';
    process.env.GH_TOKEN = 'env-github-token-value';
    const line = `${JSON.stringify({ msg: 'PROJECT-1234 env-github-token-value' })}\n`;
    expect(JSON.parse(redactLogLine(line))).toEqual({ msg: 'PROJECT-1234 [REDACTED]' });
  });

  it('masks a secret with a quote inside a JSON payload in the message', () => {
    process.env.DB_PASSWORD = 'pass"word-123';
    const line = `${JSON.stringify({ msg: `payload ${JSON.stringify({ p: 'pass"word-123' })}` })}\n`;
    const masked = redactLogLine(line);
    expect(masked.includes('word-123')).toBe(false);
    expect(JSON.parse(masked)).toEqual({ msg: 'payload {"p":"[REDACTED]"}' });
  });

  it('masks an installation token when it is the only secret on the line', () => {
    const line = `${JSON.stringify({ msg: 'failed with ghs_ABCDEF' })}\n`;
    expect(JSON.parse(redactLogLine(line))).toEqual({ msg: 'failed with [REDACTED]' });
  });

  it('returns a line without secrets unchanged', () => {
    const line = '{"level":30,"msg":"plain"}\n';
    expect(redactLogLine(line)).toBe(line);
  });

  it('masks URL userinfo when it is the only secret on the line', () => {
    const line = `${JSON.stringify({ msg: 'clone failed for https://tok123@github.com/o/r.git' })}\n`;
    const masked = redactLogLine(line);
    expect(JSON.parse(masked)).toEqual({ msg: 'clone failed for https://***@github.com/o/r.git' });
    expect(masked.endsWith('\n')).toBe(true);
  });

  it('returns a line with a credential-free URL unchanged', () => {
    const line = '{"level":30,"msg":"cloning https://github.com/o/r.git"}\n';
    expect(redactLogLine(line)).toBe(line);
  });

  it('masks a URL query when `?` is the only remote-credential trigger', () => {
    const line = `${JSON.stringify({ msg: 'clone failed for https://github.com/o/r?token=secret' })}\n`;
    expect(JSON.parse(redactLogLine(line))).toEqual({
      msg: 'clone failed for https://github.com/o/r?***',
    });
  });

  it('masks a host path query when `#` is the only remote-credential trigger', () => {
    const line = `${JSON.stringify({ msg: "push failed to 'git.example:a/b#secret'" })}\n`;
    expect(JSON.parse(redactLogLine(line))).toEqual({
      msg: "push failed to 'git.example:a/b#***'",
    });
  });

  it('masks URL userinfo before replacing a secret equal to the scheme', () => {
    process.env.SCHEME_TOKEN = 'git+https';
    const line = `${JSON.stringify({ msg: 'git+https://tok123@h/x' })}\n`;
    expect(JSON.parse(redactLogLine(line))).toEqual({ msg: '[REDACTED]://***@h/x' });
  });
});
